"""WebSocket chat routes for the PWA.

Two sockets:

- `/ws/chat/{chat_id}` — per-chat: streams text deltas / tool activity for one
  conversation. Carries client → server messages: send, stop, focus.
- `/ws/events` — global: cross-chat awareness (streaming start/done, result
  ready, title updates). Drives sidebar spinners, unread badges, in-app toasts.

The actual SDK call runs in a `ChatStreamBroker`-managed background task, so
WebSocket disconnects do not abort an in-flight response. Push delivery and
auto-title generation also live in the broker (see
`ProjectChatManager.start_stream`), not here — they must work even when zero
clients are connected.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import re
from typing import TypedDict

from starlette.websockets import WebSocket, WebSocketDisconnect

from ciao.jsonio import loads_untrusted
from ciao.voice_vocabulary import record_voice_edits
from ciao.web.auth import authorize_websocket
from ciao.web.chat_broker import STREAM_KEEPALIVE_SECONDS, ChatStream, ChatStreamBroker
from ciao.web.commands import resolve_reply_items
from ciao.web.conversation_events import control, run_message
from ciao.models import ImageAttachment
from ciao.web.project_chats import ChatInfo, ChatTurnClosingError, NativeQueueHold, ProjectChatManager, RestartDrainingError

logger = logging.getLogger(__name__)


def _recorded_turn_origin(chat: ChatInfo | None, turn_index: object) -> str:
    """The origin the engine recorded for a user turn, if any.

    A duplicate echo repeats what the engine stored, so a client that
    reconnects keeps the turn's tag. Nothing here reads the incoming frame:
    a repeat may not tag a turn the engine never tagged.
    """
    if chat is None or turn_index is None:
        return ""
    return str(chat.user_turn_origin.get(str(turn_index)) or "")


async def _resettle_after_question_answer(websocket: WebSocket, chat_id: str) -> None:
    """Re-settle a delegated attempt whose native question card was just answered.

    Best effort by design: the user's answer already succeeded, and a settlement
    that cannot be made is logged, never raised back at the socket. The control
    plane owns the decision (``resettle_after_question_answer``); this only finds
    it and runs the write off the event loop, the way ``routes_tasks`` runs every
    other control-plane call.
    """
    service = getattr(websocket.app.state, "mcp_service", None)
    plane = getattr(service, "control_plane", None)
    if plane is None:
        return
    try:
        await asyncio.to_thread(plane.resettle_after_question_answer, chat_id)
    except Exception:  # noqa: BLE001 — a settlement must never fail the answer
        logger.exception(
            "delegation: could not re-settle the attempt for chat %s after its card "
            "was answered",
            chat_id,
        )


async def _forward_stream(websocket: WebSocket, stream: ChatStream) -> bool:
    """Pump events from the stream to the WS client.

    Returns True if the client is still connected, False on disconnect.
    """
    try:
        async for payload in stream.conversation_events(mark_buffered_text=True):
            if payload.get("name") == "ciao.child_round":
                continue  # Dispatch uses the round identity; the UI uses the existing child cards.
            try:
                await websocket.send_json(payload)
            except (WebSocketDisconnect, RuntimeError):
                return False
    except Exception:
        logger.exception("Stream subscription error")
        return False
    return True


# How often the per-connection attach loop re-checks the broker for a stream
# it isn't forwarding yet. Streams can start without any client send —
# schedules, queued follow-ups, and between-turns background-subagent turns —
# so attachment can't be driven by the send path alone. Replay of buffered
# events makes the poll gap lossless.
_ATTACH_POLL_SECONDS = 0.5

# Bounds on a `queue_send_now` frame: a queue is a handful of chips, and
# entry ids are client-chosen short strings.
_MAX_QUEUE_FRAME_IDS = 100
_MAX_QUEUE_ENTRY_ID_LEN = 128

# A client send id is compared byte-for-byte, logged, and persisted in chat
# metadata, so it is restricted to a token alphabet: no whitespace, control
# characters or quotes can reach a log line or the metadata file.
_MAX_SEND_ID_LEN = 64
_SEND_ID_UNSAFE = re.compile(r"[^A-Za-z0-9_-]")
_ENCODED_SEND_ID_PREFIX = "agui_"


def _send_token(value: str) -> str:
    """Keep safe client keys; encode the whole ID when it cannot be stored verbatim.

    Reserve the encoded namespace so a literal run ID matching another run's
    derived token also gets a distinct key. The wire runId stays unchanged.
    """
    if (len(value) <= _MAX_SEND_ID_LEN and not _SEND_ID_UNSAFE.search(value)
            and not value.startswith(_ENCODED_SEND_ID_PREFIX)):
        return value
    digest = hashlib.sha256(value.encode("utf-8")).hexdigest()
    return _ENCODED_SEND_ID_PREFIX + digest[:_MAX_SEND_ID_LEN - len(_ENCODED_SEND_ID_PREFIX)]


class _RunOptions(TypedDict, total=False):
    origin: str
    run_id: str


def _send_admitted(pcm: ProjectChatManager, chat_id: str, send_id: str) -> bool:
    return pcm.find_turn_by_send_id(chat_id, send_id) is not None or pcm.has_pending_send(chat_id, send_id)


async def _admit_run(pcm: ProjectChatManager, chat_id: str, msg: dict, send_id: str) -> dict | None:
    from ciao.interaction_learning import intent

    verified = ""
    selected = "reply_suggestion_revision" in msg or "reply_suggestion_index" in msg
    # The first send consumed the offer, so its resend skips the offer and gets
    # the ordinary duplicate echo.
    if selected and not _send_admitted(pcm, chat_id, send_id):
        command = await _selected_command(pcm, chat_id, msg)
        if command is not None:
            verified = command
        # The same send can be admitted on another socket during the await.
        elif not _send_admitted(pcm, chat_id, send_id):
            return {"type": "error", "message": "This suggested reply is no longer available."}
    elif not selected and msg.get("interaction_source") in ("typed", "edited") and isinstance(msg.get("text"), str):
        action, _ = intent(msg["text"])
        if action.startswith("/") and (chat := pcm.get_chat(chat_id)) is not None:
            scope = pcm.picker_scope(chat)
            if scope is not None:
                with contextlib.suppress(OSError, ValueError):
                    await resolve_reply_items(scope, [{"command": action[1:]}])
                    if pcm.get_chat(chat_id) is chat and scope == pcm.picker_scope(chat):
                        verified = action
    return _admit_message(pcm, chat_id, msg, send_id, verified_command=verified)


async def _selected_command(pcm: ProjectChatManager, chat_id: str, msg: dict) -> str | None:
    """The offered choice's command ("" for a plain reply), or None when it is stale."""
    chat = pcm.get_chat(chat_id)
    offer = chat.reply_suggestions if chat else None
    index = msg.get("reply_suggestion_index")
    if (chat is None or offer is None or msg.get("reply_suggestion_revision") != offer["revision"]
            or type(index) is not int or not 0 <= index < len(offer["items"])
            or msg.get("images") or msg.get("origin")):
        return None
    verified = ""
    item = offer["items"][index]
    scope = pcm.picker_scope(chat)
    if scope is None or msg.get("text") != (item.get("reply") or "/" + item["command"]):
        return None
    if "command" in item:
        try:
            if await resolve_reply_items(scope, [{"command": item["command"]}]) != [item]:
                return None
            verified = "/" + item["command"]
        except (OSError, ValueError):
            return None
    # No suspension between checking ownership and consuming the offer in start_stream.
    if (chat.reply_suggestions is not offer or pcm.picker_scope(chat) != scope
            or chat.turn_owner or chat.last_response_status != "success" or not pcm.reply_candidate(chat)
            or pcm.get_active_stream(chat_id) is not None or pcm._should_defer_background_followups(chat)):
        return None
    return verified


def _admit_message(pcm: ProjectChatManager, chat_id: str, msg: dict, send_id: str,
                   *, verified_command: str = "") -> dict | None:
    """Admit before acknowledging: a suspended socket must not undo the send."""
    text = msg.get("text", "")
    target = pcm.get_chat(chat_id)
    if target is None:
        return {"type": "error", "message": "chat not found"}
    if target.archived:
        return {"type": "error", "message": "This chat has been archived.", "archived": True}

    refs = msg.get("images", [])
    if not isinstance(refs, list) or not all(isinstance(ref, str) for ref in refs):
        return {"type": "error", "message": "Invalid image references."}
    owned = pcm.find_turn_by_send_id(chat_id, send_id) if send_id else None
    duplicate = bool(send_id) and (owned is not None or pcm.has_pending_send(chat_id, send_id))
    logger.debug("ws send chat=%s send_id=%s len=%d images=%d duplicate=%s",
                 chat_id, send_id, len(str(text or "")), len(refs), duplicate)
    if duplicate:
        logger.info("Suppressing duplicate send %s for chat %s", send_id, chat_id)
        echo = {
            "type": "user_echo", "duplicate": True, "text": text,
            "images": refs, "send_id": send_id,
        }
        if owned is not None:
            echo["turn_index"] = owned.get("turn_index")
            if owned.get("sent_at"):
                echo["sent_at"] = str(owned["sent_at"])
            if origin := _recorded_turn_origin(target, owned.get("turn_index")):
                echo["origin"] = origin
        return echo
    images = []
    for ref in refs:
        attachment = pcm.resolve_image_ref(ref)
        if attachment is None:
            return {"type": "error", "message": "An attached image is unavailable. Reattach it and send again."}
        images.append(attachment)
    if not str(text or "").strip() and not images:
        if send_id:
            return {"type": "error", "message": "No text or available images to send."}
        return None

    # Only a deliberate retry is a client-settable origin.
    run_options: _RunOptions = {"origin": "retry"} if msg.get("origin") == "retry" else {}
    if msg.get("run_id") and msg["run_id"] != send_id:
        run_options["run_id"] = msg["run_id"]
    entry_id = str(msg["entry_id"]) if msg.get("entry_id") else None
    if send_id and msg.get("voice") is True:
        pcm.note_spoken_send(chat_id, send_id)
    if pcm.get_active_stream(chat_id) is not None and pcm.queue_message(
        chat_id, text, images=images or None, entry_id=entry_id, send_id=send_id, **run_options,
    ):
        reply = None  # the stream publishes its own queued acknowledgement
    else:
        reply = pcm.queue_background_followup(
            chat_id, text, images or None, entry_id=entry_id, send_id=send_id, **run_options,
        )
        if reply is None:
            if getattr(target, "memory_draft", None):
                pcm.start_stream(chat_id, text, images=images or None, send_id=send_id,
                                 _memory_draft_intent="foreground", **run_options)
            else:
                source = ""
                if "reply_suggestion_revision" in msg:
                    source = "selected"
                elif msg.get("interaction_source") in ("typed", "edited") and not refs:
                    source = msg["interaction_source"]
                    if source == "typed" and getattr(target, "reply_suggestions", None):
                        source = "alternative"
                if source:
                    pcm.start_stream(chat_id, text, send_id=send_id, _interaction_source=source,
                                     _verified_command=verified_command, **run_options)
                else:
                    pcm.start_stream(chat_id, text, images=images or None, send_id=send_id, **run_options)
            reply = {"type": "status", "message": "thinking"}
    if send_id and isinstance(target, ChatInfo):
        # Optional evidence must never fail an accepted send or escape into
        # the stream, queue, acknowledgement or exception logs.
        with contextlib.suppress(OSError, ValueError):
            if project := pcm.get_project(target.project_id):
                raw = msg.get("voice_corrections") if not msg.get("origin") and msg.get("send_id") == send_id else None
                record_voice_edits(pcm._config, project, target, send_id, text, raw)
    return reply


async def _attach_streams(websocket: WebSocket, pcm, chat_id: str) -> None:
    broker = getattr(pcm, "_broker", None)
    # A sibling task: a request must show while a long turn is being forwarded too.
    permissions = asyncio.create_task(_forward_permission_state(websocket, pcm, chat_id))
    try:
        if isinstance(broker, ChatStreamBroker):
            with broker.watch_activity(chat_id) as activity:
                await _forward_chat(websocket, pcm, chat_id, activity)
        else:
            await _forward_chat(websocket, pcm, chat_id, asyncio.Queue())
    finally:
        permissions.cancel()
        await asyncio.gather(permissions, return_exceptions=True)


async def _forward_permission_state(websocket: WebSocket, pcm, chat_id: str) -> None:
    """Send the chat's unanswered approvals on connect and whenever they change.

    A request can outlive the stream that announced it, or be settled while no
    stream runs. Each frame is the complete list, so the client replaces its
    cards instead of pairing separate shown and resolved events.
    """
    sent: tuple[object, ...] | None = None
    while True:
        state = pcm.permission_state(chat_id)
        current = (state["pending_permission"], *(request["request_id"] for request in state["requests"]))
        if current != sent:
            sent = current
            try:
                await websocket.send_json(control({"type": "permission_state", **state}))
            except (WebSocketDisconnect, RuntimeError):
                return
        await asyncio.sleep(_ATTACH_POLL_SECONDS)


async def _forward_chat(websocket: WebSocket, pcm, chat_id: str, activity: asyncio.Queue[ChatStream]) -> None:
    """Forward every broker stream for this chat until the socket dies.

    While idle it sends a keepalive every STREAM_KEEPALIVE_SECONDS so the PWA
    watchdog does not read silence as a dead socket.
    """
    last: ChatStream | None = None
    loop = asyncio.get_running_loop()
    last_sent = loop.time()
    while True:
        stream = activity.get_nowait() if not activity.empty() else pcm.get_active_stream(chat_id)
        if stream is not None and stream is not last:
            last = stream
            if not await _forward_stream(websocket, stream):
                return
            # The stream's own subscribe() was writing keepalives until it
            # ended.
            last_sent = loop.time()
            # Immediately re-check: a queued follow-up or background stream
            # may already have replaced the one that just finished.
            continue
        if loop.time() - last_sent >= STREAM_KEEPALIVE_SECONDS:
            try:
                await websocket.send_json(control({"type": "keepalive"}))
            except (WebSocketDisconnect, RuntimeError):
                return
            last_sent = loop.time()
        try:
            batch = await asyncio.wait_for(activity.get(), timeout=_ATTACH_POLL_SECONDS)
        except asyncio.TimeoutError:
            continue
        if batch is last:
            continue
        last = batch
        if not await _forward_stream(websocket, batch):
            return
        last_sent = loop.time()


async def ws_chat(websocket: WebSocket) -> None:
    """Per-chat streaming WebSocket."""
    if not await authorize_websocket(websocket):
        return

    await websocket.accept()
    chat_id = websocket.path_params["chat_id"]
    pcm = websocket.app.state.project_chat_manager
    app = websocket.app

    async def respond(payload: dict) -> None:
        await websocket.send_json(control(payload))

    if pcm.get_chat(chat_id) is None:
        await respond({"type": "error", "message": "chat not found"})
        await websocket.close(code=4004)
        return

    is_focused = False

    def _set_focused(value: bool) -> None:
        nonlocal is_focused
        if value == is_focused:
            return
        is_focused = value
        delta = 1 if value else -1
        app.state.focused_chats[chat_id] = max(
            0, app.state.focused_chats.get(chat_id, 0) + delta
        )

    # One persistent attach loop per connection: it re-attaches to any
    # in-flight stream (buffered-event replay covers the gap) and picks up
    # streams that start without a client send — schedules, queued
    # follow-ups, and between-turns background-subagent turns.
    forward_task: asyncio.Task = asyncio.create_task(
        _attach_streams(websocket, pcm, chat_id)
    )

    try:
        while True:
            raw = await websocket.receive_text()
            try:
                msg = loads_untrusted(raw)
            except ValueError:
                try:
                    await respond({"type": "error", "message": "invalid json"})
                except (WebSocketDisconnect, RuntimeError):
                    break
                continue
            if not isinstance(msg, dict):
                # Valid JSON that is not an object (`[1]`, `"x"`, `5`, `null`)
                # has no fields to read; answer it rather than let `.get` end
                # the socket.
                try:
                    await respond({"type": "error", "message": "invalid frame"})
                except (WebSocketDisconnect, RuntimeError):
                    break
                continue

            msg_type = msg.get("type")

            if msg_type == "focus":
                _set_focused(bool(msg.get("focused")))
                continue

            if msg_type == "stop":
                await pcm.stop_chat(chat_id)
                try:
                    await respond({"type": "status", "message": "stopped"})
                except (WebSocketDisconnect, RuntimeError):
                    break
                continue

            if msg_type == "permission_response":
                # Approve/deny reply to a prior ``permission_request``. The
                # provider acknowledgement is sent back as a result event; the
                # client keeps the card retryable until that acknowledgement.
                request_id = str(msg.get("request_id", ""))
                raw_approved = msg.get("approved")
                session_id = str(msg.get("session_id") or "").strip()
                reason = str(msg.get("reason", ""))
                if request_id and not isinstance(raw_approved, bool):
                    try:
                        await respond({
                            "type": "permission_response_result",
                            "request_id": request_id,
                            **({"session_id": session_id} if session_id else {}),
                            "ok": False,
                            "error": "Permission approval must be a JSON boolean.",
                            "retryable": False,
                        })
                    except (WebSocketDisconnect, RuntimeError):
                        break
                    continue
                if request_id:
                    permission_payload = {
                        "request_id": request_id,
                        "approved": bool(raw_approved),
                        "reason": reason,
                    }
                    if session_id:
                        permission_payload["session_id"] = session_id
                    result = await pcm.respond_permission(
                        chat_id,
                        **permission_payload,
                    )
                    try:
                        await respond({
                            "type": "permission_response_result",
                            "request_id": request_id,
                            "session_id": session_id,
                            "ok": result.ok,
                            "error": result.error,
                            "retryable": result.retryable,
                            **({"expired": True} if result.expired else {}),
                            **({"already_resolved": True} if result.already_resolved else {}),
                        })
                    except (WebSocketDisconnect, RuntimeError):
                        break
                continue

            if msg_type == "question_response":
                request_id = str(msg.get("request_id", "")).strip()
                session_id = str(msg.get("session_id") or "").strip()
                raw_answers = msg.get("answers")
                answers: dict[str, list[str]] = {}
                if isinstance(raw_answers, dict):
                    for question_id, values in raw_answers.items():
                        if isinstance(values, list):
                            answers[str(question_id)] = [
                                str(value) for value in values
                            ]
                action = str(msg.get("action") or "").strip().lower()
                if request_id and action not in {"reply", "cancel"}:
                    try:
                        await respond({
                            "type": "question_response_result",
                            "request_id": request_id,
                            **({"session_id": session_id} if session_id else {}),
                            "ok": False,
                            "state": "rejected",
                            "error": "Question action must be reply or cancel.",
                            "retryable": False,
                        })
                    except (WebSocketDisconnect, RuntimeError):
                        break
                    continue
                if request_id:
                    question_payload = {
                        "request_id": request_id,
                        "answers": answers,
                        "action": action,
                    }
                    if session_id:
                        question_payload["session_id"] = session_id
                    result = await pcm.respond_question(
                        chat_id,
                        **question_payload,
                    )
                    try:
                        await respond({
                            "type": "question_response_result",
                            "request_id": request_id,
                            **({"session_id": session_id} if session_id else {}),
                            "ok": result.ok,
                            "state": "cancelled" if action == "cancel" else "answered",
                            "error": result.error,
                            "retryable": result.retryable,
                            **({"delivered_as_message": True} if result.delivered_as_message else {}),
                            **({"already_resolved": True} if result.already_resolved else {}),
                        })
                    except (WebSocketDisconnect, RuntimeError):
                        break
                    if result.ok and not result.delivered_as_message:
                        # Answering a native card starts no turn, so nothing else
                        # re-settles a delegated attempt the card was holding at
                        # ``needs_you`` with a `done` report already on it (#1110).
                        # Best effort: a settlement that cannot be made must not
                        # fail the answer the user just gave. A dead form's reply
                        # starts a turn, whose own result settles the attempt.
                        await _resettle_after_question_answer(websocket, chat_id)
                continue

            if msg_type == "capability_response":
                # Answer to a prior ``model_capability_question`` (image
                # input against a non-vision model). ``action`` is switch,
                # picker, or cancel; switch carries the chosen ``model_id``.
                # Stale request ids are dropped silently like the other
                # response verbs.
                request_id = str(msg.get("request_id", "")).strip()
                action = str(msg.get("action", "")).strip()
                model_id = str(msg.get("model_id", "")).strip()
                if request_id and action:
                    pcm.respond_capability(
                        chat_id,
                        request_id=request_id,
                        action=action,
                        model_id=model_id,
                    )
                continue

            if msg_type == "queue_reorder":
                pcm.reorder_queue(
                    chat_id,
                    entry_id=str(msg.get("entry_id", "")),
                    before_id=str(msg.get("before_id")) if msg.get("before_id") else None,
                )
                continue

            if msg_type == "queue_edit":
                images: list[ImageAttachment] = []
                for ref in msg.get("images", []):
                    attachment = pcm.resolve_image_ref(ref)
                    if attachment:
                        images.append(attachment)
                pcm.edit_queue(
                    chat_id,
                    entry_id=str(msg.get("entry_id", "")),
                    text=str(msg.get("text", "")),
                    images=images or None,
                )
                continue

            if msg_type in ("queue_take", "queue_take_ack"):
                entry_id = msg.get("entry_id")
                if not isinstance(entry_id, str) or not 0 < len(entry_id) <= _MAX_QUEUE_ENTRY_ID_LEN:
                    continue
                if msg_type == "queue_take_ack":
                    pcm.queue_take_ack(chat_id, entry_id)
                    continue
                take_request_id = msg.get("request_id")
                if (
                    not isinstance(take_request_id, str)
                    or not 0 < len(take_request_id) <= _MAX_QUEUE_ENTRY_ID_LEN
                ):
                    continue
                taken = pcm.take_queue_for_edit(chat_id, entry_id)
                await respond({
                    "type": "queue_take_result", "request_id": take_request_id,
                    "entry_id": entry_id, "ok": taken is not None,
                    "text": taken["text"] if taken else "",
                    "images": taken["images"] if taken else [],
                })
                continue

            if msg_type == "queue_remove":
                pcm.remove_queue(
                    chat_id,
                    entry_id=str(msg.get("entry_id", "")),
                )
                continue

            if msg_type == "queue_send_now":
                # Same trust rules as the other queue frames: the socket is
                # bound to this chat, so ids only ever match its own queue.
                # Shape and size are checked here.
                raw_ids = msg.get("entry_ids")
                interrupt = msg.get("interrupt", False)
                if isinstance(raw_ids, list) and len(raw_ids) > _MAX_QUEUE_FRAME_IDS:
                    try:
                        await respond({
                            "type": "queue_send_error",
                            "message": f"Send up to {_MAX_QUEUE_FRAME_IDS} queued messages at a time.",
                        })
                    except (WebSocketDisconnect, RuntimeError):
                        break
                    continue
                if (
                    isinstance(raw_ids, list)
                    and raw_ids
                    and all(
                        isinstance(x, str) and 0 < len(x) <= _MAX_QUEUE_ENTRY_ID_LEN
                        for x in raw_ids
                    )
                    and isinstance(interrupt, bool)
                    and (not interrupt or len(raw_ids) == 1)
                ):
                    try:
                        accepted: bool | NativeQueueHold
                        if interrupt:
                            accepted = await pcm.stop_and_send_queued(chat_id, raw_ids[0])
                        else:
                            accepted = await pcm.send_queued_now(chat_id, raw_ids)
                    except RestartDrainingError as exc:
                        # "Send now" can start a turn; same answer as a message.
                        try:
                            await respond({
                                "type": "server_restarting",
                                "message": str(exc),
                            })
                        except (WebSocketDisconnect, RuntimeError):
                            break
                    except Exception as exc:
                        logger.exception("queue_send_now failed for %s", chat_id)
                        try:
                            await respond({
                                "type": "queue_send_error", "message": str(exc), "entry_ids": raw_ids,
                            })
                        except (WebSocketDisconnect, RuntimeError):
                            break
                    else:
                        if accepted:
                            continue
                        try:
                            # A retry racing native settlement is still queued,
                            # not a failed send. Refresh only this socket.
                            if isinstance(accepted, NativeQueueHold):
                                await respond({
                                    "type": "queue_state", "queue": accepted.queue,
                                })
                                continue
                            await respond({
                                "type": "queue_send_error",
                                "message": "Check the queue and try again once the chat is ready.",
                                "entry_ids": raw_ids,
                            })
                        except (WebSocketDisconnect, RuntimeError):
                            break
                continue

            if msg_type is None or msg_type == "message":
                try:
                    msg = run_message(msg, chat_id)
                    send_id = _send_token(msg["send_id"])
                except ValueError:
                    await respond({"type": "error", "message": "invalid run"})
                    continue
                try:
                    reply = await _admit_run(pcm, chat_id, msg, send_id)
                except ChatTurnClosingError as exc:
                    reply = {"type": "error", "message": str(exc), "retryable": True}
                except RestartDrainingError as exc:
                    reply = {"type": "server_restarting", "message": str(exc)}
                except Exception as exc:
                    logger.exception("Failed to admit message for %s", chat_id)
                    reply = {"type": "error", "message": str(exc)}
                if reply is not None:
                    if send_id and reply["type"] in {"error", "server_restarting"}:
                        reply["send_id"] = send_id
                    try:
                        await respond(reply)
                    except (WebSocketDisconnect, RuntimeError):
                        break

    except WebSocketDisconnect:
        pass
    finally:
        if is_focused:
            app.state.focused_chats[chat_id] = max(
                0, app.state.focused_chats.get(chat_id, 0) - 1
            )
        # Detach forwarders; the underlying stream keeps running server-side
        # so a later reconnect can resume it.
        if not forward_task.done():
            forward_task.cancel()


async def ws_events(websocket: WebSocket) -> None:
    """Global awareness WebSocket. Streams cross-chat lifecycle events.

    Event payloads (JSON):
    - `chat_streaming_started`  {chat_id, project_id, background?}  (background: a wake)
    - `chat_streaming_done`     {chat_id, project_id, is_error, last_error}
    - `chat_result_ready`       {event_id, chat_id, project_id, title, snippet}
    - `server_health_alert`     {event_id, time, title, body} (no chat or unread count)
    - `chat_read`               {chat_id, last_read_at}
    - `chat_unread`             {chat_id, last_read_at}  (marked unread on purpose)
    - `chat_pin_changed`        {chat_id, path, dismissed_paths, revision}
    - `chat_actions_changed`    {chat_id, actions}  (the whole list; [] = none)
    - `chat_title`              {chat_id, title}
    - `chat_shells`             {chat_id, project_id, running_shells}  (background shells running now)
    - `chat_agents`             {chat_id, project_id, running_agents}  (live-session subagents tracked now)
    - `chat_stalled`            {chat_id, project_id, stalled}  ({since, step_open, disk}; null = the turn spoke again or ended)
    - `chat_result_pending`     {chat_id, pending} (reply still in progress, independent of shells)
    - `server_restarting`       {message}  (restart drain began; show overlay)

    On connect, sends a snapshot of currently-active streams so a fresh client
    can paint sidebar indicators without waiting for the next event.
    """
    if not await authorize_websocket(websocket):
        return

    await websocket.accept()
    pcm = websocket.app.state.project_chat_manager

    # Attach before the snapshot is built: an event published between the
    # snapshot and the subscription would otherwise be lost, and a lost
    # `chat_streaming_done` leaves the client believing the turn still runs.
    subscription = pcm.events.attach()

    # Snapshot: tell the client which chats are currently streaming so the
    # sidebar dots render immediately on reload.
    try:
        snapshot = []
        for cid in pcm.active_stream_chat_ids():
            chat = pcm.get_chat(cid)
            entry = {
                "chat_id": cid,
                "project_id": chat.project_id if chat else "",
            }
            if pcm.background_stream_active(cid):
                entry["background"] = True
            snapshot.append(entry)
        await websocket.send_json({
            "type": "snapshot",
            "active_streams": snapshot,
            # Late connectors that missed `server_restarting` still get the
            # overlay instead of a chat-level turn rejection.
            "restarting": bool(getattr(pcm, "_restart_draining", False)),
            # Durable pinned-file state per chat id (#1118), each value the
            # same `{path, dismissed_paths, revision}` payload the
            # `chat_pin_changed` event and a pin PATCH carry. Every persisted
            # chat is listed, INCLUDING unpinned and archived ones: a client
            # reconnecting after a gap has to be able to close a pin the engine
            # no longer holds, and it cannot do that for a chat that is absent.
            "chat_pins": pcm.chat_pin_states,
            # Sparse and COMPLETE: the map replaces the client's cache, so a chat missing from it has no actions.
            "chat_actions": pcm.chat_action_states,
            # Sparse and COMPLETE, like chat_actions: chat id -> background shells running now, read
            # from the live sessions. A chat missing from it runs none (an engine restart empties it).
            "running_shells": pcm.running_shells_by_chat(),
            "running_agents": pcm.running_agents_by_chat(),
            # Sparse and COMPLETE: running turns that went silent.
            "stalled": pcm.stalled_turns_by_chat(),
            "result_pending": pcm.pending_result_chat_ids(),
            "keyboard_shortcuts": (
                websocket.app.state.app_settings.settings.keyboard_shortcuts or {}
                if getattr(websocket.app.state, "app_settings", None) is not None else {}
            ),
            "keyboard_send_mode": (
                websocket.app.state.app_settings.settings.keyboard_send_mode or "modifier"
                if getattr(websocket.app.state, "app_settings", None) is not None else "modifier"
            ),
            "appearance": (
                websocket.app.state.app_settings.appearance_payload()
                if getattr(websocket.app.state, "app_settings", None) is not None else None
            ),
            "keyboard_revision": (
                hashlib.sha256(
                    json.dumps([
                        websocket.app.state.app_settings.settings.keyboard_shortcuts or {},
                        websocket.app.state.app_settings.settings.keyboard_send_mode or "modifier",
                    ], sort_keys=True, separators=(",", ":")).encode("utf-8")
                ).hexdigest()
                if getattr(websocket.app.state, "app_settings", None) is not None else ""
            ),
        })
    except (WebSocketDisconnect, RuntimeError):
        subscription.close()
        return
    except BaseException:
        # Anything else must not leave the subscriber queue registered.
        subscription.close()
        raise

    sub_task: asyncio.Task | None = None

    async def _pump_events() -> None:
        try:
            async for payload in subscription:
                await websocket.send_json(payload)
        except (WebSocketDisconnect, RuntimeError):
            return
        # The hub ended the stream (queue overflow). Close the socket so the
        # client reconnects and takes a fresh snapshot.
        with contextlib.suppress(RuntimeError):
            await websocket.close()

    sub_task = asyncio.create_task(_pump_events())
    try:
        while True:
            # Drain client → server messages so disconnects are noticed quickly.
            # The events socket is one-way; ignore any payloads.
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        subscription.close()
        if sub_task is not None and not sub_task.done():
            sub_task.cancel()
