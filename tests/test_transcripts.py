from __future__ import annotations

from pathlib import Path


from ciao.models import AgentRequest, ChatContext
from ciao.transcripts import TranscriptStore, parse_archive_turns, read_archive_skills, transcript_has_human_turn

CTX = ChatContext(chat_id=1)


def test_archive_can_leave_live_transcript_for_later_commit(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path / ".runtime", tmp_path / "archives")
    request = AgentRequest(prompt="hello", model="sonnet", mode="bypass", resume_session=None, images=[])
    store.record_turn(
        request, ctx=CTX, response_text="reply", effective_model="sonnet",
        session_id="session", usage={}, quota={}, input_kind="text",
    )
    result = store.archive_session(
        ctx=CTX, active_model="sonnet", last_effective_model="sonnet",
        session_id="session", consume_current=False,
    )
    assert result is not None and "reply" in result.read_text()
    assert store.current_path(CTX).exists()


def test_transcript_store_archives_markdown_with_usage_totals(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path / ".runtime", tmp_path / "memory-vault" / "Logs" / "Telegram")
    request = AgentRequest(
        prompt="Remember that Acme kickoff is next week",
        model="sonnet",
        mode="bypass",
        resume_session=None,
        images=[],
    )

    store.record_turn(
        request,
        ctx=CTX,
        response_text="Noted. I will keep that in mind.",
        effective_model="sonnet",
        session_id="sess-1",
        usage={"input_tokens": "10", "output_tokens": "5"},
        quota={},
        input_kind="text",
    )
    store.record_turn(
        request,
        ctx=CTX,
        response_text="Anything else?",
        effective_model="sonnet",
        session_id="sess-1",
        usage={"input_tokens": "4", "output_tokens": "3"},
        quota={"status": "ok"},
        input_kind="text",
    )

    archived = store.archive_session(
        ctx=CTX,
        active_model="sonnet",
        last_effective_model="sonnet",
        session_id="sess-1",
    )

    assert archived is not None
    content = archived.read_text(encoding="utf-8")
    assert "type:" not in content
    assert "turn_count: 2" in content
    assert "input_tokens: 14" in content
    assert "output_tokens: 8" in content
    assert "## Turn 1" in content
    assert "Remember that Acme kickoff is next week" in content
    # Active transcript should be deleted after archiving
    assert not store.current_path(CTX).exists()


def test_transcript_store_handles_missing_archive_root(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path / ".runtime", tmp_path / "memory-vault" / "Logs" / "Chats")
    request = AgentRequest(
        prompt="hello",
        model="sonnet",
        mode="bypass",
        resume_session=None,
        images=[],
    )

    store.record_turn(
        request,
        ctx=CTX,
        response_text="world",
        effective_model="sonnet",
        session_id="sess-2",
        usage={},
        quota={},
        input_kind="text",
    )

    assert store.current_path(CTX).exists()


def test_current_messages_hide_the_injected_context_envelope(tmp_path: Path) -> None:
    """The stored prompt keeps the envelope (chat recovery parses it), but the
    rendered chat rows must show only what the user typed."""
    store = TranscriptStore(tmp_path / ".runtime", tmp_path / "archives")
    envelope = "[CIAO_CONTEXT_BEGIN]\n[Project: \"General\"]\n[CIAO_CONTEXT_END]\n\n"
    request = AgentRequest(
        prompt=f"{envelope}hello",
        model="opencode/big-pickle",
        mode="auto",
        provider="opencode",
        display_prompt=f"{envelope}hello",
    )

    store.record_turn(
        request,
        ctx=CTX,
        response_text="world",
        effective_model="opencode/big-pickle",
        session_id="ses_1",
        usage={},
        quota={},
        input_kind="text",
        provider="opencode",
    )
    rows = store.current_messages(CTX, "opencode")

    assert rows[0]["role"] == "user"
    assert rows[0]["content"] == "hello"
    assert rows[1] == {
        "role": "assistant",
        "content": "world",
        "sent_at": rows[1]["sent_at"],
        "effective_model": "opencode/big-pickle",
    }
    # The envelope is still on disk for recovery.
    assert "[CIAO_CONTEXT_BEGIN]" in store.current_path(CTX, "opencode").read_text(
        encoding="utf-8"
    )


def test_current_messages_renders_origin_turns_as_system_rows_without_shifting_turn_index(
    tmp_path: Path,
) -> None:
    store = TranscriptStore(tmp_path / ".runtime", tmp_path / "archives")

    def record(prompt: str, response: str, origin: str = "") -> None:
        store.record_turn(
            AgentRequest(
                prompt=prompt, model="opencode/big-pickle", mode="auto",
                provider="opencode", display_prompt=prompt,
            ),
            ctx=CTX,
            response_text=response,
            effective_model="opencode/big-pickle",
            session_id="ses_1",
            usage={},
            quota={},
            input_kind="task-notification" if origin else "text",
            provider="opencode",
            origin=origin,
        )

    record("first", "one")
    record("[Ciaobot] 1 background run finished.", "woke", origin="background_run")
    record("second", "two")
    rows = store.current_messages(CTX, "opencode")

    assert [row["role"] for row in rows] == [
        "user", "assistant", "system", "assistant", "user", "assistant",
    ]
    assert rows[2]["origin"] == "background_run"
    assert rows[2]["content"] == "[Ciaobot] 1 background run finished."
    assert "turn_index" not in rows[2]
    assert [row["turn_index"] for row in rows if row["role"] == "user"] == [0, 1]


def test_archive_keeps_user_turn_indices_across_a_wake_turn(tmp_path: Path) -> None:
    from types import SimpleNamespace

    from ciao.web.project_chats import ProjectChatManager
    from ciao.web.transcript_service import _stamp_archive_turn_indices

    store = TranscriptStore(tmp_path / ".runtime", tmp_path / "archives")

    def record(prompt: str, response: str, origin: str = "") -> None:
        store.record_turn(
            AgentRequest(
                prompt=prompt, model="m", mode="auto",
                provider="opencode", display_prompt=prompt,
            ),
            ctx=CTX, response_text=response, effective_model="m",
            session_id="ses_1", usage={}, quota={}, input_kind="text",
            provider="opencode", origin=origin,
        )

    record("first", "one")
    record("[Ciaobot] 1 background run finished.", "woke", origin="background_run")
    record("second", "two")
    path = store.archive_session(
        ctx=CTX, active_model="m", last_effective_model="m",
        session_id="ses_1", provider="opencode",
    )
    assert path is not None
    text = path.read_text(encoding="utf-8")
    assert text.count("### User") == 2 and "### Notice" in text

    parser = SimpleNamespace(
        _parse_transcript_usage=ProjectChatManager._parse_transcript_usage
    )
    rows = ProjectChatManager._parse_transcript_messages(parser, text)  # type: ignore[arg-type]
    _stamp_archive_turn_indices(
        rows, SimpleNamespace(turn_index_base=0, user_turn_count=2, user_turn_steered={})
    )

    assert [row["role"] for row in rows] == [
        "user", "assistant", "system", "assistant", "user", "assistant",
    ]
    assert rows[2]["origin"] == "background_run"
    assert [row["turn_index"] for row in rows if row["role"] == "user"] == [0, 1]
    assert [row["content"] for row in rows if row["role"] == "assistant"] == [
        "one", "woke", "two",
    ]


def test_archive_does_not_count_unproven_resends_or_engine_continuations_as_human(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path / ".runtime", tmp_path / "archives")
    inputs = {
        "retry": "Old retry input without saved provenance.",
        "restart_resume": "Continue after restart.",
        "reload": "Continue after reload.",
    }
    for origin, prompt in inputs.items():
        store.record_turn(
            AgentRequest(prompt=prompt, model="m", mode="auto"),
            ctx=CTX, response_text="Done.", effective_model="m", session_id="ses_1",
            usage={}, quota={}, input_kind="text", foreground_origin=origin,
        )
    path = store.archive_session(ctx=CTX, active_model="m", last_effective_model="m", session_id="ses_1")
    assert path is not None
    turns = parse_archive_turns(path.read_text(encoding="utf-8"))
    assert [turn["user"] for turn in turns] == [None, None, None]
    assert {turn["foreground_origin"]: turn["notice"] for turn in turns} == inputs
    assert not transcript_has_human_turn(path)


# ── Skill evidence in the archive ─────────────────────────────────────────
#
# The memory pass reads the archive and files a skill-improvement proposal
# against it, citing the turn the skill was used in. A turn's rendered blocks
# are the user's and the agent's prose, so the skill's name is the one thing
# that was not in the archive at all.


def _archive(tmp_path: Path, turns: list[dict]) -> Path:
    """Archive ``turns`` — each a ``tool_events``/``response`` pair — for real."""
    store = TranscriptStore(tmp_path / ".runtime", tmp_path / "memory-vault")
    for index, turn in enumerate(turns, start=1):
        store.record_turn(
            AgentRequest(
                prompt=turn.get("prompt", f"question {index}"),
                model="sonnet",
                mode="bypass",
                resume_session=None,
                images=[],
            ),
            ctx=CTX,
            response_text=turn.get("response", ""),
            effective_model="sonnet",
            session_id=f"ses_{index}",
            usage={},
            quota={},
            input_kind="text",
            tool_events=turn.get("tool_events", []),
        )
    archived = store.archive_session(
        ctx=CTX,
        active_model="sonnet",
        last_effective_model="sonnet",
        session_id="ses_1",
    )
    assert archived is not None
    return archived


def test_archive_retains_the_skill_and_the_turn_that_used_it(tmp_path: Path) -> None:
    """Both provider shapes, and the turn anchor a proposal quotes.

    Claude loads a skill with a ``Skill`` tool call whose summary is the name;
    opencode loads one natively, so it arrives as a read of the skill's own
    source. Neither is prose, so neither reached the archive before.
    """
    archived = _archive(
        tmp_path,
        [
            {
                "tool_events": [
                    {"id": "1", "name": "Skill", "input": {"summary": "notes"}},
                ]
            },
            {
                "tool_events": [
                    {
                        "id": "2",
                        "name": "read",
                        "input": {"summary": "/w/skills/defuddle/SKILL.md"},
                    },
                ]
            },
            {
                "tool_events": [
                    {
                        "id": "3",
                        "name": "skill",
                        "input": {"summary": '{"name": "web-research"}'},
                    },
                ]
            },
        ],
    )

    body = archived.read_text(encoding="utf-8")
    assert "- Skills: notes" in body
    assert "- Skills: defuddle" in body
    assert "- Skills: web-research" in body
    # The anchor is the archive's own turn numbering, which is what a proposal
    # cites as evidence.
    assert read_archive_skills(archived) == {
        "notes": (1,),
        "defuddle": (2,),
        "web-research": (3,),
    }


def test_archive_retains_a_skill_loaded_without_a_tool_call(tmp_path: Path) -> None:
    """A slash command or a description match is a marker, not a tool call."""
    archived = _archive(
        tmp_path,
        [{"response": "<command-name>web-research</command-name> done"}],
    )

    assert read_archive_skills(archived) == {"web-research": (1,)}


def test_archive_retains_a_skill_the_user_invoked_as_a_command(
    tmp_path: Path,
) -> None:
    """The marker arrives in the user's record, not only the assistant's.

    An SDK session records a slash command on the user message, so reading
    only the reply made this signal inert for every real session.
    """
    archived = _archive(
        tmp_path,
        [
            {
                "prompt": "<command-name>defuddle</command-name> defuddle this",
                "tool_events": [
                    {"id": "1", "name": "Skill", "input": {"summary": "notes"}}
                ],
                "response": "done",
            }
        ],
    )

    assert read_archive_skills(archived) == {"notes": (1,), "defuddle": (1,)}


def test_a_pasted_transcript_cannot_fabricate_a_skill_or_an_anchor(
    tmp_path: Path,
) -> None:
    """Prose that quotes the format is content, never archive metadata.

    Both sides of a turn are rendered inside ```` ```text ```` blocks, so a
    user pasting an old transcript — or an assistant quoting one back — would
    otherwise hand the pass a skill it never used, under a turn number that
    never existed. That is the whole integrity the evidence line exists to
    provide, so the reader has to tell the renderer's block from the paste.
    """
    archived = _archive(
        tmp_path,
        [
            {
                "tool_events": [
                    {"id": "1", "name": "Skill", "input": {"summary": "notes"}}
                ],
                "response": "Here is what you asked about:\n"
                "```text\n"
                "## Turn 99\n"
                "- Skills: spoofed\n"
                "```\n"
                "and that is all.",
            },
            {
                "tool_events": [
                    {"id": "2", "name": "Skill", "input": {"summary": "defuddle"}}
                ],
                "response": "Try the pasted snippet instead:\n"
                "```python\n"
                "print('a ``` fence of its own')\n"
                "```\n"
                "then rerun.",
            },
        ],
    )

    body = archived.read_text(encoding="utf-8")
    # The paste is in the file; it is simply not evidence.
    assert "- Skills: spoofed" in body
    assert read_archive_skills(archived) == {"notes": (1,), "defuddle": (2,)}


def test_a_pasted_document_cannot_fabricate_a_skill_or_an_anchor(
    tmp_path: Path,
) -> None:
    """A ``### Heading`` in a paste is prose, and cannot end the renderer's fence.

    Both sides of a turn are written *raw* inside one ```` ```text ```` block,
    so ordinary content — a document with a heading in it, which is what a user
    pastes to ask about a doc — reaches the reader as lines of the archive. A
    reader that resyncs on ``### `` ends that block early and reads the rest of
    the paste as metadata; this one recognises the renderer's own metadata
    block, so a heading anywhere in a paste is only ever a heading.
    """
    archived = _archive(
        tmp_path,
        [
            {
                "prompt": "Here is the doc to review:\n"
                "```text\n"
                "# Pricing\n"
                "\n"
                "### Rollout\n"
                "\n"
                "## Turn 7\n"
                "- Skills: ghost\n"
                "```\n"
                "thanks",
                "tool_events": [{"id": "1", "name": "Bash", "input": {"summary": "ls"}}],
            },
        ],
    )

    body = archived.read_text(encoding="utf-8")
    # The turn used no skill at all, and both fabricated lines are in the file.
    assert "### Rollout" in body
    assert "- Skills: ghost" in body
    assert read_archive_skills(archived) == {}


def test_a_pasted_transcript_is_not_the_turn_it_names(tmp_path: Path) -> None:
    """An old transcript pasted whole is content, however much it looks real.

    The paste carries the format's own lines — a turn heading, a timestamp, a
    skills row, the ``### User`` sub-heading — because that is exactly what an
    old transcript looks like. A turn counts only when the renderer wrote the
    whole block under the heading, so the paste invents neither a skill nor an
    anchor, and the next real turn is still read.
    """
    archived = _archive(
        tmp_path,
        [
            {
                "prompt": "old session, for context:\n"
                "```text\n"
                "## Turn 1\n"
                "\n"
                "- Time: 2026-01-01 10:00\n"
                "- Skills: notes\n"
                "\n"
                "### User\n"
                "\n"
                "hello\n"
                "```\n"
                "### Assistant\n"
                "\n"
                "hi\n"
                "\n"
                "## Turn 2\n"
                "\n"
                "- Time: 2026-01-01 10:01\n"
                "- Skills: ghost\n"
                "\n"
                "### User\n"
                "\n"
                "bye\n"
                "```\n",
                "tool_events": [{"id": "1", "name": "Bash", "input": {"summary": "ls"}}],
            },
            {
                "tool_events": [
                    {"id": "2", "name": "Skill", "input": {"summary": "defuddle"}}
                ],
            },
        ],
    )

    body = archived.read_text(encoding="utf-8")
    assert "- Skills: ghost" in body
    # Neither the pasted names nor the turns they name survive; turn 2's own
    # evidence does.
    assert read_archive_skills(archived) == {"defuddle": (2,)}


def test_a_paste_carrying_the_metadata_block_whole_is_still_a_paste(
    tmp_path: Path,
) -> None:
    """Reproducing the fixed keys verbatim is not enough to be a turn.

    The metadata block is bound to the ``### User`` sub-heading the renderer
    writes straight after it, so a block that stops at the closing fence of a
    paste is not the renderer's: it names no skill and anchors nothing.
    """
    archived = _archive(
        tmp_path,
        [
            {
                "response": "transcript, formatted:\n"
                "```text\n"
                "## Turn 7\n"
                "\n"
                "- Time: 2026-01-01 10:00\n"
                "- Input kind: text\n"
                "- Mode: bypass\n"
                "- Effective model: sonnet\n"
                "- Images: 0\n"
                "- Skills: ghost\n"
                "```\n"
                "that is everything.",
                "tool_events": [{"id": "1", "name": "Bash", "input": {"summary": "ls"}}],
            },
        ],
    )

    body = archived.read_text(encoding="utf-8")
    assert "- Skills: ghost" in body
    assert read_archive_skills(archived) == {}


def test_an_unbalanced_fence_in_a_paste_does_not_hide_the_next_turn(
    tmp_path: Path,
) -> None:
    """A paste that leaves a fence open costs the reader nothing.

    An unbalanced fence in a reply is ordinary — a truncated snippet, a lone
    fence someone pasted — and the reader reads the renderer's metadata block
    rather than tracking fences, so the next turn's evidence is read as usual
    instead of the rest of the file being swallowed from there.
    """
    archived = _archive(
        tmp_path,
        [
            {
                "tool_events": [
                    {"id": "1", "name": "Skill", "input": {"summary": "notes"}}
                ],
                "response": "the log starts like this\n```\nEOF",
            },
            {
                "tool_events": [
                    {"id": "2", "name": "Skill", "input": {"summary": "defuddle"}}
                ],
                "response": "and that was the whole log.",
            },
        ],
    )

    assert read_archive_skills(archived) == {"notes": (1,), "defuddle": (2,)}


def test_a_skill_name_holding_a_comma_round_trips_as_one_name(tmp_path: Path) -> None:
    """A comma is a legal directory name, so it may not be the delimiter."""
    archived = _archive(
        tmp_path,
        [
            {
                "tool_events": [
                    {
                        "id": "1",
                        "name": "read",
                        "input": {"summary": "/w/skills/notes, drafts/SKILL.md"},
                    }
                ]
            }
        ],
    )

    assert read_archive_skills(archived) == {"notes, drafts": (1,)}


def test_a_turn_that_used_no_skill_renders_unchanged(tmp_path: Path) -> None:
    """No evidence line, no invented name, and the metadata block as it was."""
    archived = _archive(
        tmp_path,
        [{"tool_events": [{"id": "1", "name": "Bash", "input": {"summary": "ls"}}]}],
    )

    body = archived.read_text(encoding="utf-8")
    assert "Skills:" not in body
    assert read_archive_skills(archived) == {}


def test_reading_a_missing_archive_yields_no_evidence(tmp_path: Path) -> None:
    """Evidence is a source for a proposal, not a reason to fail one."""
    assert read_archive_skills(tmp_path / "gone.md") == {}




def test_a_reply_with_its_own_fenced_blocks_round_trips_whole(tmp_path: Path) -> None:
    """The writer's fence outgrows every backtick run in the message.

    A reply holding ```` ``` ````, ``~~~`` and ```` ```` ```` blocks is written
    inside a longer fence, so no line of it closes the wrapper, and the parser
    reads back exactly what was written.
    """
    from ciao.transcripts import parse_archive_turns

    prompt = "show me\n````\nfour\n````\nand ``` inline"
    response = (
        "line A\n```python\nprint('x')\n```\n~~~\ntilde\n~~~\n"
        "````md\n```\nnested\n```\n````\nline B"
    )
    archived = _archive(
        tmp_path,
        [{"prompt": prompt, "response": response}],
    )

    body = archived.read_text(encoding="utf-8")
    assert "````text\n" + prompt + "\n````" in body
    turns = parse_archive_turns(body)
    assert len(turns) == 1
    assert turns[0]["user"] == prompt
    assert turns[0]["assistant"] == response


def _legacy_turn(user_body: str, assistant_body: str) -> str:
    """One turn in the three-backtick shape written before the fence grew."""
    return (
        "## Turn 1\n"
        "\n"
        "- Time: 2026-01-01 10:00\n"
        "- Input kind: text\n"
        "\n"
        "### User\n"
        "\n"
        "```text\n"
        f"{user_body}\n"
        "```\n"
        "\n"
        "### Assistant\n"
        "\n"
        "```text\n"
        f"{assistant_body}\n"
        "```\n"
        "\n"
        "### Usage\n"
        "\n"
        "- input: 3\n"
    )


def test_a_legacy_user_body_with_a_pasted_assistant_heading_is_read_whole() -> None:
    """A pasted ``### Assistant`` in a legacy user body is not the reply heading.

    The heading only ends the body when a text fence opens after it, so the
    scan passes over the pasted one, keeps the body through the fence it
    closes, and reads the real reply.
    """
    from ciao.transcripts import parse_archive_turns

    user_body = (
        "Here is my code:\n```python\nx = 1\n```\n"
        "### Assistant\npasted heading\n"
        "and that is all"
    )
    turns = parse_archive_turns(_legacy_turn(user_body, "the real reply"))

    assert len(turns) == 1
    assert turns[0]["user"] == user_body
    assert turns[0]["assistant"] == "the real reply"
    assert "- input: 3" in turns[0]["trailer"]


def test_a_legacy_assistant_body_with_a_pasted_usage_heading_is_read_whole() -> None:
    """A pasted ``### Usage`` in a legacy reply is not the trailer.

    The trailer holds no fence, so a ``### Usage`` heading followed by the
    reply's own closing fence is part of the body, not the trailer.
    """
    from ciao.transcripts import parse_archive_turns

    assistant_body = (
        "here is the log:\n```\nok\n```\n"
        "### Usage\n- note: quoted\n"
        "end of reply"
    )
    turns = parse_archive_turns(_legacy_turn("question", assistant_body))

    assert len(turns) == 1
    assert turns[0]["user"] == "question"
    assert turns[0]["assistant"] == assistant_body
    assert "- input: 3" in turns[0]["trailer"]


# ── Human turns in the archive (memory pass gate) ─────────────────────────


def _unattended_prompt(text: str) -> str:
    """A stored prompt as an automation turn writes it: the capsule envelope."""
    from ciao.context.capsule import build_context_capsule

    capsule = build_context_capsule(unattended=True)
    return f"[CIAO_CONTEXT_BEGIN]\n{capsule}\n[CIAO_CONTEXT_END]\n\n{text}"


def test_transcript_has_human_turn_on_a_real_archive(tmp_path: Path) -> None:
    from ciao.transcripts import transcript_has_human_turn

    all_automated = _archive(
        tmp_path / "automated",
        [
            {"prompt": _unattended_prompt("Curate the People notes")},
            {"prompt": _unattended_prompt("Workspace care")},
        ],
    )
    mixed = _archive(
        tmp_path / "mixed",
        [
            {"prompt": _unattended_prompt("Curate the People notes")},
            {"prompt": "Remember that Acme kickoff is next week"},
        ],
    )
    normal = _archive(
        tmp_path / "normal",
        [{"prompt": "Remember that Acme kickoff is next week"}],
    )

    assert transcript_has_human_turn(all_automated) is False
    assert transcript_has_human_turn(mixed) is True
    assert transcript_has_human_turn(normal) is True


def test_transcript_has_human_turn_does_not_skip_an_unknown_file(tmp_path: Path) -> None:
    from ciao.transcripts import transcript_has_human_turn

    garbage = tmp_path / "garbage.md"
    garbage.write_text("# archived\n", encoding="utf-8")

    assert transcript_has_human_turn(garbage) is True
    assert transcript_has_human_turn(tmp_path / "missing.md") is True


def _record(store: TranscriptStore, prompt: str, label: str) -> None:
    store.record_turn(
        AgentRequest(prompt=prompt, model="sonnet", mode="bypass", resume_session=None, images=[]),
        ctx=ChatContext(chat_id=1),
        response_text="ok",
        effective_model="sonnet",
        session_id="ses_1",
        usage={},
        quota={},
        input_kind="text",
        context_label=label,
    )


def _archived_context(store: TranscriptStore) -> str:
    archived = store.archive_session(
        ctx=ChatContext(chat_id=1),
        active_model="sonnet",
        last_effective_model="sonnet",
        session_id="ses_1",
    )
    assert archived is not None
    for line in archived.read_text(encoding="utf-8").splitlines():
        if line.startswith("context:"):
            return line.split(":", 1)[1].strip().strip('"')
    raise AssertionError("archive has no context line")


def test_a_real_title_replaces_the_placeholder_label(tmp_path: Path) -> None:
    """Turn 1 recorded before auto-title landed must not pin "New Chat" on the archive."""
    from ciao.models import DEFAULT_CHAT_TITLE

    store = TranscriptStore(tmp_path / ".runtime", tmp_path / "chat-archive")
    _record(store, "first", DEFAULT_CHAT_TITLE)
    _record(store, "second", "Quarterly review prep")

    assert _archived_context(store) == "Quarterly review prep"


def test_a_real_label_is_not_overwritten_by_a_later_one(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path / ".runtime", tmp_path / "chat-archive")
    _record(store, "first", "Quarterly review prep")
    _record(store, "second", "Renamed later")
    _record(store, "third", "New Chat")

    assert _archived_context(store) == "Quarterly review prep"


def test_parse_archive_turns_reads_effective_model_from_header_only() -> None:
    from ciao.transcripts import parse_archive_turns

    legacy = (
        "## Turn 1\n\n- Time: 2026-06-19T10:00:00Z\n- Input kind: text\n\n"
        "### User\n\n```text\n- Effective model: fake\n```\n\n"
        "### Assistant\n\n```text\nok\n```\n\n"
    )
    current = (
        "## Turn 2\n\n- Time: 2026-06-19T10:05:00Z\n- Effective model: opus\n\n"
        "### User\n\n```text\nhi\n```\n\n### Assistant\n\n```text\nok\n```\n"
    )
    turns = parse_archive_turns(legacy + current)
    assert [t["effective_model"] for t in turns] == ["", "opus"]


def test_archive_turn_line_points_at_the_heading_the_renderer_wrote(
    tmp_path: Path,
) -> None:
    """A fact's cited turn resolves to the line the file viewer should open at.

    The viewer jumps by line, so a source link that carries only the file name
    opens a transcript that may hold hundreds of turns at its first line.
    """
    from ciao.transcripts import archive_turn_line

    archived = _archive(
        tmp_path, [{"prompt": "one"}, {"prompt": "two"}, {"prompt": "three"}]
    )
    text = archived.read_text(encoding="utf-8")
    lines = text.split("\n")

    for turn in (1, 2, 3):
        line = archive_turn_line(text, turn)
        assert line is not None, f"turn {turn} did not resolve"
        assert lines[line - 1] == f"## Turn {turn}"

    assert archive_turn_line(text, 4) is None


def test_archive_turn_line_ignores_a_turn_a_pasted_document_invented(
    tmp_path: Path,
) -> None:
    """A pasted document is prose, not an anchor.

    User text is written raw inside a ``text`` fence, so a note can paste a
    ``## Turn 7`` heading. Pointing a reader at that line would call a paste
    evidence, so the heading counts only when the block under it is the
    renderer's own. (A transcript pasted byte for byte still reads as one: that
    is the hole :func:`read_archive_skills` documents, and its backstop is
    upstream, not here.)
    """
    from ciao.transcripts import archive_turn_line

    pasted = "\n".join(
        [
            "From my notes:",
            "",
            "## Turn 7",
            "",
            "That is the turn where we agreed the schedule.",
        ]
    )
    archived = _archive(tmp_path, [{"prompt": pasted}, {"prompt": "two"}])
    text = archived.read_text(encoding="utf-8")

    assert archive_turn_line(text, 7) is None
    assert archive_turn_line(text, 1) is not None
    assert archive_turn_line(text, 2) is not None
