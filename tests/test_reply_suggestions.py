import asyncio

import pytest

from ciao.models import ResultEvent
from ciao.web.commands import Command, validate_reply_items
from ciao.web.routes_chat import _admit_run
from tests.test_archive_suggestions import _call, _ready
from tests.test_chat_teardown_refusal import _make_manager


@pytest.mark.parametrize("items", [
    [], [{"reply": str(i)} for i in range(4)], [{"reply": "A"}, {"reply": "a"}],
    [{"reply": "Yes", "label": "No"}], [{"reply": "Yes", "command": "review"}],
    [{"command": "/review"}], [{"command": "review now"}], [{"command": "../review"}],
    *([{"reply": s}] for s in ("", " Yes", "a" * 121, "Yes\nNo", "Y\u200bes", "Yes /review", "<hidden>")),
])
def test_closed_visible_items(items):
    with pytest.raises(ValueError):
        validate_reply_items(items)


@pytest.mark.parametrize("description", ["", "  ", "a" * 257])
def test_command_scope_cannot_be_hidden_or_truncated(description):
    with pytest.raises(ValueError):
        validate_reply_items([{"command": "review", "description": description}], stored=True)


@pytest.mark.parametrize("change", ["handover", "mode"])
async def test_scope_change_retires_published_offer(tmp_path, change):
    pcm, chat = _ready(tmp_path)
    offer = {"revision": "a" * 32, "items": [{"reply": "Show me"}]}
    chat.reply_suggestions = offer
    pcm._save()
    if change == "handover":
        pcm.handover_chat(chat.chat_id, provider="opencode", model="openai/gpt-5.6")
    else:
        pcm.update_chat(chat.chat_id, mode="plan")
    assert chat.reply_suggestions is None
    assert _make_manager(tmp_path).get_chat(chat.chat_id).reply_suggestions is None
    if change == "mode":
        # Even a stale persisted offer must not admit a choice in plan mode.
        chat.reply_suggestions = offer
        assert chat.to_dict()["reply_suggestions"] is None
    msg = {"text": "Show me", "reply_suggestion_revision": offer["revision"], "reply_suggestion_index": 0}
    assert (await _admit_run(pcm, chat.chat_id, msg, "one"))["type"] == "error"


async def test_concurrent_selection_while_resolving_command(tmp_path, monkeypatch):
    pcm, chat = _ready(tmp_path)
    items = [{"command": "review", "description": "Inspect changes"}]
    chat.reply_suggestions = {"revision": "a" * 32, "items": items}
    msg = {"text": "/review", "reply_suggestion_revision": "a" * 32, "reply_suggestion_index": 0}
    entered, release = asyncio.Event(), asyncio.Event()
    seen = []

    async def resolve(scope, requested):
        assert requested == [{"command": "review"}]
        entered.set()
        await release.wait()
        return items

    async def run(chat_id, prompt, **kwargs):
        seen.append(prompt)
        yield ResultEvent(type="result", result="Done")

    monkeypatch.setattr("ciao.web.routes_chat.resolve_reply_items", resolve)
    monkeypatch.setattr(pcm, "stream_chat", run)
    async with asyncio.timeout(3):
        delayed = asyncio.create_task(_admit_run(pcm, chat.chat_id, msg, "one"))
        await entered.wait()
        assert (await _admit_run(pcm, chat.chat_id, {"text": "Instead"}, "two"))["type"] == "status"
        await pcm._streaming.drive_task(chat.chat_id)
        release.set()
        assert (await delayed)["type"] == "error"
    assert seen == ["Instead"]


async def test_resend_during_command_resolution_is_a_duplicate(tmp_path, monkeypatch):
    pcm, chat = _ready(tmp_path)
    items = [{"command": "review", "description": "Inspect changes"}]
    chat.reply_suggestions = {"revision": "a" * 32, "items": items}
    msg = {"text": "/review", "reply_suggestion_revision": "a" * 32, "reply_suggestion_index": 0}
    gates = [asyncio.Event(), asyncio.Event()]
    waiting = []
    seen = []

    async def resolve(scope, requested):
        gate = gates[len(waiting)]
        waiting.append(gate)
        await gate.wait()
        return items

    async def run(chat_id, prompt, **kwargs):
        seen.append(prompt)
        yield ResultEvent(type="result", result="Done")

    monkeypatch.setattr("ciao.web.routes_chat.resolve_reply_items", resolve)
    monkeypatch.setattr(pcm, "stream_chat", run)
    async with asyncio.timeout(3):
        sends = [asyncio.create_task(_admit_run(pcm, chat.chat_id, msg, "one")) for _ in gates]
        while len(waiting) < 2:
            await asyncio.sleep(0)
        gates[0].set()
        assert (await sends[0])["type"] == "status"
        # A later offer must survive the resend of the message that took the first one.
        later = {"revision": "b" * 32, "items": [{"reply": "Show me"}]}
        chat.reply_suggestions = later
        gates[1].set()
        echo = await sends[1]
        assert echo["type"] == "user_echo" and echo["duplicate"]
        assert chat.reply_suggestions is later
        await pcm._streaming.drive_task(chat.chat_id)
    assert seen == ["/review"]


@pytest.mark.parametrize("selection", ["reply", "command", "typed"])
async def test_exact_send_consumes_whole_set_once(tmp_path, monkeypatch, selection):
    pcm, chat = _ready(tmp_path)
    offer = {"revision": "a" * 32, "items": [
        {"reply": "Show me"}, {"command": "review", "description": "Inspect changes"},
    ]}
    chat.reply_suggestions = offer
    assert (await _call(pcm, chat))[1]["reply_suggestions"] == offer
    seen = []

    async def run(chat_id, prompt, **kwargs):
        seen.append(prompt)
        yield ResultEvent(type="result", result="Done")

    monkeypatch.setattr(pcm, "stream_chat", run)
    commands = []
    monkeypatch.setattr("ciao.web.commands.list_picker_entries", lambda *_: (commands, []))
    reply = {"text": "Show me", "reply_suggestion_revision": offer["revision"], "reply_suggestion_index": 0}
    command = {**reply, "text": "/review", "reply_suggestion_index": 1}
    for bad in (command, {**reply, "text": "Show me "}, {**reply, "reply_suggestion_revision": "old"},
                {**reply, "images": ["photo"]}, {**reply, "origin": "retry"},
                {"text": "Show me", "reply_suggestion_index": 0},
                *({**reply, "reply_suggestion_index": i} for i in (False, -1, 2, "0", None))):
        assert (await _admit_run(pcm, chat.chat_id, bad, "one"))["type"] == "error"
    commands.append(Command("review", "Changed", "", "project", ""))
    assert (await _admit_run(pcm, chat.chat_id, command, "one"))["type"] == "error"
    assert chat.reply_suggestions is offer and not seen
    commands[0].description = "Inspect changes"
    message = {"reply": reply, "command": command, "typed": {"text": "Something else"}}[selection]
    assert (await _admit_run(pcm, chat.chat_id, message, "one"))["type"] == "status"
    assert chat.reply_suggestions is None
    # A resend of the accepted message is a duplicate; any other send is stale.
    echo = await _admit_run(pcm, chat.chat_id, message, "one")
    assert echo["type"] == "user_echo" and echo["duplicate"] and echo["text"] == message["text"]
    assert (await _admit_run(pcm, chat.chat_id, reply, "two"))["type"] == "error"
    await asyncio.wait_for(pcm._streaming.drive_task(chat.chat_id), 2)
    assert seen == [message["text"]]
