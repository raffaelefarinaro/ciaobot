"""The Unsure page: the list parser and `/api/memory/unsure`.

`<vault>/Workspace/Unsure.md` is the list a care run or memory pass writes when
it is not sure enough to write something down. The page reads it parsed and
ticks, unticks or removes one line, named by a hash of its exact text.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from starlette.testclient import TestClient

from ciao import unsure_list as ul
from ciao.config import CiaoConfig, WorkspaceConfig
from ciao.file_kernel import queue_lock
from ciao.web.app import create_app
from tests.session import signed_in

PLAIN = (
    "- [ ] Should I remember that Mo now works at Acme? He said he was leaving. "
    "— unsure because two notes disagree; source: People/Mo.md; 2026-11-23"
)
DROP = '- [ ] drop memory: "Prefers terse replies" — unsure because it may be stale; source: care run; 2026-11-20'
COMPLETE = PLAIN.replace("He said he was leaving.", 'He said he was leaving. "Mo works at Acme."').replace("; source:", "; to: People/Mo.md; source:")
OBSERVATION = (
    "- [x] observation: You like short status updates. — seen in: c1, c2 "
    "— unsure because seen in two chats; source: c2; 2026-11-21"
)
RESTORE = '- [ ] restore to profile: "Lives in Zurich" — removed because no typed turn said it; source: pass-1; 2026-11-22'
REPO = "- [ ] repo ~/repos/app: Run the tests with uv. — unsure because not confirmed; source: chat-9; 2026-11-22"
RULE = "- [ ] rule flip memory/stale-days: 30 -> 45 — unsure because the operator has not approved the change; source: care run; 2026-11-22"
CATEGORY = "- [ ] category: Add a category for recipes? — unsure because none fits; source: chat-3; 2026-11-24"
LIST = "\n".join([
    "# Unsure",
    "",
    "Some prose the person wrote.",
    PLAIN,
    DROP,
    OBSERVATION,
    "```",
    "- [ ] inside a fence, not an item",
    "```",
    "- a plain bullet someone typed",
    RESTORE,
    REPO,
    RULE,
    CATEGORY,
    "",
])


def test_parser_reads_kinds_titles_reasons_sources_and_dates() -> None:
    items = ul.parse_list(LIST)
    assert [i["kind"] for i in items] == ["", "drop", "observation", "", "restore", "repo", "rule", "category"]
    plain = items[0]
    assert plain["title"] == "Should I remember that Mo now works at Acme?"
    assert plain["text"].endswith("He said he was leaving.")
    assert (plain["reason"], plain["source"], plain["date"]) == ("two notes disagree", "People/Mo.md", "2026-11-23")
    assert plain["checked"] is False and plain["malformed"] is False
    assert plain["id"] == ul.line_id(PLAIN)
    assert items[1]["qualifier"] == "memory"
    # A machine-style line with no sentence keeps its whole first clause as the title.
    assert items[1]["title"] == '"Prefers terse replies"'
    assert items[2]["checked"] is True
    assert items[2]["title"] == "You like short status updates."
    assert items[4]["reason"] == "no typed turn said it"
    assert items[5]["qualifier"] == "~/repos/app"
    assert items[6]["qualifier"] == "memory/stale-days"


def test_parser_keeps_a_reason_that_holds_semicolons_and_reads_plural_sources() -> None:
    line = (
        "- [ ] Did the summary change the decision? — unsure because the note records one default; "
        "the later review reports no new decision; sources: chat-a and chat-b; 2026-11-27"
    )
    item = ul.parse_item(line)
    assert item["reason"] == "the note records one default; the later review reports no new decision"
    assert item["source"] == "chat-a and chat-b"
    assert item["date"] == "2026-11-27"


def test_parser_shows_malformed_lines_and_skips_fenced_code() -> None:
    items = ul.parse_list(LIST)
    assert not any("inside a fence" in i["raw"] for i in items)
    bullet = items[3]
    assert bullet["malformed"] is True
    assert bullet["title"] == "a plain bullet someone typed"
    assert bullet["raw"] == "- a plain bullet someone typed"
    no_tail = ul.parse_item("- [ ] Just a sentence with no tail")
    assert no_tail["title"] == "Just a sentence with no tail"
    assert no_tail["reason"] == "" and no_tail["malformed"] is False


def _write(vault: Path, text: str) -> Path:
    path = vault / "Workspace" / "Unsure.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def test_tick_untick_and_remove_change_only_that_line(tmp_path: Path) -> None:
    original = LIST.replace(PLAIN, COMPLETE)
    path = _write(tmp_path, original)
    body = ul.change_line(tmp_path, "tick", ul.line_id(COMPLETE))
    assert path.read_text(encoding="utf-8") == original.replace(COMPLETE, COMPLETE.replace("- [ ]", "- [x]", 1))
    assert body["counts"] == {"waiting": 6, "ticked": 2}
    ticked = COMPLETE.replace("- [ ]", "- [x]", 1)
    ul.change_line(tmp_path, "untick", ul.line_id(ticked))
    assert path.read_text(encoding="utf-8") == original
    body = ul.change_line(tmp_path, "remove", ul.line_id(DROP))
    assert path.read_text(encoding="utf-8") == original.replace(DROP + "\n", "")
    assert all(i["raw"] != DROP for i in body["items"])


def test_a_changed_line_is_a_conflict_and_nothing_is_written(tmp_path: Path) -> None:
    path = _write(tmp_path, LIST)
    stale = ul.line_id(PLAIN + " edited")
    with pytest.raises(ul.UnsureError) as caught:
        ul.change_line(tmp_path, "tick", stale)
    assert (caught.value.status, caught.value.code) == (409, "line_changed")
    assert path.read_text(encoding="utf-8") == LIST


def test_a_plain_bullet_cannot_be_ticked_but_can_be_removed(tmp_path: Path) -> None:
    _write(tmp_path, LIST)
    bullet = "- a plain bullet someone typed"
    with pytest.raises(ul.UnsureError) as caught:
        ul.change_line(tmp_path, "tick", ul.line_id(bullet))
    assert caught.value.status == 400
    ul.change_line(tmp_path, "remove", ul.line_id(bullet))
    assert bullet not in (tmp_path / "Workspace" / "Unsure.md").read_text(encoding="utf-8")


def test_a_failed_write_leaves_the_file_as_it_was(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = _write(tmp_path, LIST)

    def boom(target: Path, text: str) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(ul, "write_queue_atomically", boom)
    with pytest.raises(OSError):
        ul.change_line(tmp_path, "remove", ul.line_id(PLAIN))
    assert path.read_text(encoding="utf-8") == LIST


def test_a_change_waits_for_an_append_holding_the_lock_and_keeps_its_line(tmp_path: Path) -> None:
    path = _write(tmp_path, LIST.replace(PLAIN, COMPLETE))
    done = threading.Event()
    with queue_lock(path):
        worker = threading.Thread(target=lambda: (ul.change_line(tmp_path, "tick", ul.line_id(COMPLETE)), done.set()))
        worker.start()
        time.sleep(0.2)
        # The page's write is waiting on the lock this append holds.
        assert not done.is_set()
        assert ul.append_unsure(tmp_path, [ul.UnsureItem("A new item.", reason="new")], today="2026-11-27")
    worker.join(5)
    text = path.read_text(encoding="utf-8")
    assert "- [x] Should I remember" in text
    assert "A new item. — unsure because new" in text


def test_links_and_oversized_lists_are_refused(tmp_path: Path) -> None:
    outside = tmp_path / "outside.md"
    outside.write_text(PLAIN + "\n", encoding="utf-8")
    vault = tmp_path / "vault"
    (vault / "Workspace").mkdir(parents=True)
    os.symlink(outside, vault / "Workspace" / "Unsure.md")
    for call in (lambda: ul.read_list(vault), lambda: ul.change_line(vault, "remove", ul.line_id(PLAIN))):
        with pytest.raises(ul.UnsureError) as caught:
            call()
        assert (caught.value.status, caught.value.code) == (422, "not_plain_file")
    assert outside.read_text(encoding="utf-8") == PLAIN + "\n"

    linked = tmp_path / "linked"
    linked.mkdir()
    os.symlink(tmp_path / "vault" / "Workspace", linked / "Workspace")
    with pytest.raises(ul.UnsureError):
        ul.read_list(linked)

    big = tmp_path / "big"
    _write(big, "# Unsure\n" + (PLAIN + "\n") * (ul.MAX_FILE_BYTES // len(PLAIN) + 2))
    with pytest.raises(ul.UnsureError) as caught:
        ul.read_list(big)
    assert caught.value.status == 413


def test_no_list_is_found_false(tmp_path: Path) -> None:
    assert ul.read_list(tmp_path) == {"found": False, "items": [], "counts": {"waiting": 0, "ticked": 0}}


@pytest.fixture
def setup(tmp_path: Path) -> SimpleNamespace:
    cfg = CiaoConfig(
        pwa_auth_token="test-secret",
        workspace_root=tmp_path,
        state_path=tmp_path / ".runtime",
        media_root=tmp_path / "media",
        vault_root=tmp_path / "memory-vault",
        workspaces={
            "personal": WorkspaceConfig(name="personal", vault_root="memory-vault/personal"),
            "work": WorkspaceConfig(name="work", vault_root="memory-vault/work"),
        },
    )
    app = create_app(cfg)
    return SimpleNamespace(
        app=app,
        client=signed_in(TestClient(app)),
        vault=tmp_path / "memory-vault" / "personal",
        root=tmp_path,
    )


def test_route_reads_the_named_workspace_list(setup: SimpleNamespace) -> None:
    _write(setup.vault, LIST)
    _write(setup.root / "memory-vault" / "work", "# Unsure\n" + CATEGORY + "\n")
    body = setup.client.get("/api/memory/unsure?workspace=personal").json()
    assert body["found"] is True
    assert body["workspace"] == "personal"
    assert body["path"] == "memory-vault/personal/Workspace/Unsure.md"
    assert body["counts"] == {"waiting": 7, "ticked": 1}
    assert body["items"][0]["title"] == "Should I remember that Mo now works at Acme?"
    work = setup.client.get("/api/memory/unsure?workspace=work").json()
    assert [i["kind"] for i in work["items"]] == ["category"]


def test_route_requires_a_session_and_a_known_workspace(setup: SimpleNamespace) -> None:
    anonymous = TestClient(setup.app)
    assert anonymous.get("/api/memory/unsure?workspace=personal").status_code == 401
    assert anonymous.post("/api/memory/unsure", json={"workspace": "personal", "op": "remove", "id": "0" * 16}).status_code in (401, 403)
    assert setup.client.get("/api/memory/unsure").status_code == 400
    assert setup.client.get("/api/memory/unsure?workspace=nope").status_code == 400
    missing = setup.client.get("/api/memory/unsure?workspace=personal").json()
    assert missing["found"] is False and missing["items"] == []


def test_route_changes_one_line_and_answers_the_list(setup: SimpleNamespace, caplog: pytest.LogCaptureFixture) -> None:
    path = _write(setup.vault, LIST.replace(PLAIN, COMPLETE))
    lookup = setup.client.get(
        "/api/memory/managed-queue", params={"workspace": "personal", "question_item_id": ul.line_id(COMPLETE)},
    )
    assert lookup.status_code == 200 and lookup.json()["questions"] == []
    caplog.set_level(logging.DEBUG)
    resp = setup.client.post("/api/memory/unsure", json={"workspace": "personal", "op": "tick", "id": ul.line_id(COMPLETE)})
    assert resp.status_code == 200
    assert resp.json()["counts"] == {"waiting": 6, "ticked": 2}
    assert "- [x] Should I remember" in path.read_text(encoding="utf-8")
    stale = setup.client.post("/api/memory/unsure", json={"workspace": "personal", "op": "tick", "id": ul.line_id(COMPLETE)})
    assert stale.status_code == 409
    assert stale.json() == {"error": "the list changed; reload it", "code": "line_changed"}
    assert "Mo now works" not in caplog.text


def test_route_takes_no_path_and_rejects_bad_bodies(setup: SimpleNamespace) -> None:
    _write(setup.vault, LIST)
    post = setup.client.post
    assert post("/api/memory/unsure", json={"workspace": "personal", "op": "erase", "id": ul.line_id(PLAIN)}).status_code == 400
    assert post("/api/memory/unsure", json={"workspace": "personal", "op": "tick", "id": "../etc"}).status_code == 400
    assert post("/api/memory/unsure", content=b"[1]").status_code == 400
    assert post("/api/memory/unsure", content=b"{" + b" " * (40 * 1024) + b"}").status_code == 413
    # A path in the body is ignored: the file is fixed under the workspace's vault.
    other = setup.root / "elsewhere.md"
    other.write_text(PLAIN + "\n", encoding="utf-8")
    resp = post("/api/memory/unsure", json={"workspace": "personal", "op": "remove", "id": ul.line_id(PLAIN), "path": str(other)})
    assert resp.status_code == 200
    assert other.read_text(encoding="utf-8") == PLAIN + "\n"


@pytest.mark.parametrize("separator", ["\u2028", "\u0085", "\x0b", "\x0c", "\x1c", "\r"])
def test_only_newlines_end_a_line_for_the_reader_and_the_writer(tmp_path: Path, separator: str) -> None:
    # A separator inside a line keeps it one line: it can be acted on, it
    # cannot hide a second item, and a tick lands on its own box only.
    hidden = f'- [ ] Is this one item?{separator}- [ ] Or a hidden second one? "Exact." — unsure because test; to: profile; source: chat-1; 2026-11-27'
    text = f"# Unsure\n\n{hidden}\n{PLAIN}\n"
    path = _write(tmp_path, text)
    items = ul.parse_list(text)
    assert len(items) == 2
    assert items[0]["raw"].startswith("- [ ] Is this one item?")
    body = ul.change_line(tmp_path, "tick", items[0]["id"])
    after = path.read_bytes().decode("utf-8")
    assert after == text.replace("- [ ] Is this one item?", "- [x] Is this one item?", 1)
    assert after.count("- [x]") == 1
    assert body["counts"] == {"waiting": 1, "ticked": 1}


def test_crlf_lines_keep_their_ending(tmp_path: Path) -> None:
    text = f"# Unsure\r\n\r\n{PLAIN}\r\n{DROP}\r\n"
    path = _write(tmp_path, "")
    path.write_bytes(text.encode("utf-8"))
    ul.change_line(tmp_path, "tick", ul.line_id(DROP))
    assert path.read_bytes().decode("utf-8") == text.replace("- [ ] drop", "- [x] drop", 1)


def test_identical_lines_are_told_apart_and_only_one_changes(tmp_path: Path) -> None:
    text = f"# Unsure\n\n{PLAIN}\n{DROP}\n{PLAIN}\n"
    path = _write(tmp_path, text)
    ids = [i["id"] for i in ul.parse_list(text)]
    assert ids[0] != ids[2]
    assert ids[0] == ul.line_id(PLAIN, 0) and ids[2] == ul.line_id(PLAIN, 1)
    ul.change_line(tmp_path, "remove", ids[2])
    assert path.read_text(encoding="utf-8") == f"# Unsure\n\n{PLAIN}\n{DROP}\n"
    # The second copy is gone: its id no longer names anything.
    with pytest.raises(ul.UnsureError):
        ul.change_line(tmp_path, "tick", ids[2])


def test_the_heading_and_prose_can_never_be_named(tmp_path: Path) -> None:
    path = _write(tmp_path, LIST)
    for line in ("# Unsure", "Some prose the person wrote.", "- [ ] inside a fence, not an item"):
        with pytest.raises(ul.UnsureError) as caught:
            ul.change_line(tmp_path, "remove", ul.line_id(line))
        assert caught.value.code == "line_changed"
    assert path.read_text(encoding="utf-8") == LIST


def test_kinds_are_lower_case_only() -> None:
    assert ul.parse_item("- [ ] Observation: Not a kind. — unsure because x")["kind"] == ""
    assert ul.parse_item("- [ ] observation: A kind. — unsure because x")["kind"] == "observation"


def test_a_hard_linked_list_is_refused_and_its_twin_untouched(tmp_path: Path) -> None:
    path = _write(tmp_path, LIST)
    twin = tmp_path / "twin.md"
    os.link(path, twin)
    with pytest.raises(ul.UnsureError) as caught:
        ul.change_line(tmp_path, "tick", ul.line_id(PLAIN))
    assert caught.value.code == "not_plain_file"
    assert twin.read_text(encoding="utf-8") == LIST


def test_route_answers_busy_quickly_while_the_lock_is_held(setup: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    path = _write(setup.vault, LIST)
    monkeypatch.setattr(ul.change_line, "__kwdefaults__", {**ul.change_line.__kwdefaults__, "lock_timeout_s": 0.3})
    held = threading.Event()
    release = threading.Event()

    def hold() -> None:
        with queue_lock(path):
            held.set()
            release.wait(10)

    holder = threading.Thread(target=hold)
    holder.start()
    held.wait(5)
    try:
        started = time.monotonic()
        resp = setup.client.post("/api/memory/unsure", json={"workspace": "personal", "op": "tick", "id": ul.line_id(PLAIN)})
        assert resp.status_code == 503
        assert resp.json()["code"] == "busy"
        assert time.monotonic() - started < 5
    finally:
        release.set()
        holder.join(5)
    assert path.read_text(encoding="utf-8") == LIST


class _Schedules:
    def __init__(self, status: str) -> None:
        self.status = status

    def get_with_revision(self, schedule_id: str) -> tuple[SimpleNamespace, str]:
        return (SimpleNamespace(schedule_id=schedule_id, last_status=self.status), "r1")


def test_route_refuses_writes_while_care_runs(setup: SimpleNamespace) -> None:
    path = _write(setup.vault, LIST)
    setup.app.state.schedule_manager = _Schedules("running")
    resp = setup.client.post("/api/memory/unsure", json={"workspace": "personal", "op": "remove", "id": ul.line_id(PLAIN)})
    assert resp.status_code == 423
    assert resp.json()["code"] == "care_running"
    assert path.read_text(encoding="utf-8") == LIST
    # Reading is still fine, and a finished run lets the write through.
    assert setup.client.get("/api/memory/unsure?workspace=personal").status_code == 200
    setup.app.state.schedule_manager = _Schedules("ok")
    ok = setup.client.post("/api/memory/unsure", json={"workspace": "personal", "op": "remove", "id": ul.line_id(PLAIN)})
    assert ok.status_code == 200


def test_route_refuses_a_large_declared_body_without_reading_it(setup: SimpleNamespace) -> None:
    resp = setup.client.post(
        "/api/memory/unsure", content=b"{}", headers={"content-length": "999999", "content-type": "application/json"},
    )
    assert resp.status_code == 413
    assert resp.json()["code"] == "too_large"


def test_route_names_a_link_with_its_own_code(setup: SimpleNamespace, tmp_path: Path) -> None:
    outside = tmp_path / "outside.md"
    outside.write_text(PLAIN + "\n", encoding="utf-8")
    (setup.vault / "Workspace").mkdir(parents=True)
    os.symlink(outside, setup.vault / "Workspace" / "Unsure.md")
    resp = setup.client.get("/api/memory/unsure?workspace=personal")
    assert resp.status_code == 422
    assert resp.json()["code"] == "not_plain_file"


def test_parser_reads_the_destination_and_the_quoted_line() -> None:
    line = (
        '- [ ] Should I remember that Mo now works at Acme? He said so. "Mo works at Acme since November 2026." '
        "— unsure because two notes disagree; to: People/Mo.md; source: chat-1a2b3c4d and chat-5e6f7a8b; 2026-11-26"
    )
    item = ul.parse_item(line)
    assert item["title"] == "Should I remember that Mo now works at Acme?"
    assert item["proposal"] == "Mo works at Acme since November 2026."
    assert item["destination"] == "People/Mo.md"
    assert item["source"] == "chat-1a2b3c4d and chat-5e6f7a8b"
    assert item["reason"] == "two notes disagree"
    # Either order closes the tail, and a reason with "; " in it is kept whole.
    swapped = ul.parse_item("- [ ] Q? — unsure because a; b; source: chat-1; to: profile; 2026-11-20")
    assert (swapped["reason"], swapped["source"], swapped["destination"]) == ("a; b", "chat-1", "profile")
    # A drop or restore line's quoted entry is its proposal, even when it is the whole text.
    assert ul.parse_item(DROP)["proposal"] == "Prefers terse replies"
    assert ul.parse_item(RESTORE)["proposal"] == "Lives in Zurich"
    # Lines written before `to:` existed carry no destination and no invented line.
    plain = ul.parse_item(PLAIN)
    assert (plain["destination"], plain["proposal"]) == ("", "")


def test_an_item_renders_its_destination_before_its_source() -> None:
    item = ul.UnsureItem("Mo works at Acme?", reason="one chat", source="chat-1", destination="People/Mo.md")
    line = ul.render_line(item, today="2026-11-26")
    assert line == "- [ ] Mo works at Acme? — unsure because one chat; to: People/Mo.md; source: chat-1; 2026-11-26"
    assert ul.parse_item(line)["destination"] == "People/Mo.md"


def test_restore_puts_a_removed_line_back_where_it_was(tmp_path: Path) -> None:
    path = _write(tmp_path, LIST)
    ul.change_line(tmp_path, "remove", ul.line_id(DROP))
    body = ul.restore_line(tmp_path, DROP, before=ul.line_id(OBSERVATION))
    assert path.read_text(encoding="utf-8") == LIST
    assert [i["raw"] for i in body["items"]].count(DROP) == 1
    # Again: the list already holds it, so nothing changes.
    ul.restore_line(tmp_path, DROP, before=ul.line_id(OBSERVATION))
    assert path.read_text(encoding="utf-8") == LIST


def test_restore_without_its_neighbours_goes_to_the_end(tmp_path: Path) -> None:
    path = _write(tmp_path, "# Unsure\n\n" + PLAIN + "\n")
    ul.restore_line(tmp_path, DROP, before=ul.line_id("- [ ] gone since"))
    assert path.read_text(encoding="utf-8") == "# Unsure\n\n" + PLAIN + "\n" + DROP + "\n"
    (tmp_path / "Workspace" / "Unsure.md").unlink()
    ul.restore_line(tmp_path, PLAIN)
    assert path.read_text(encoding="utf-8") == "# Unsure\n\n" + PLAIN + "\n"


def test_restore_goes_back_under_its_own_heading(tmp_path: Path) -> None:
    a, b, c = (f"- [ ] Item {n}? — unsure because x; source: chat-1; 2026-11-20" for n in "abc")
    original = "\n".join(["# Unsure", "", "## People", a, b, "", "## Projects", c, ""])
    path = _write(tmp_path, original)
    assert [i["section"] for i in ul.parse_list(original)] == ["People", "People", "Projects"]
    # b was the last line under People: it goes back after a, not before c under Projects.
    ul.change_line(tmp_path, "remove", ul.line_id(b))
    ul.restore_line(tmp_path, b, before=ul.line_id(c), after=ul.line_id(a), section="People")
    assert path.read_text(encoding="utf-8") == original
    # c was the only line under Projects: it goes back under that heading, not after b.
    ul.change_line(tmp_path, "remove", ul.line_id(c))
    ul.restore_line(tmp_path, c, after=ul.line_id(b), section="Projects")
    assert path.read_text(encoding="utf-8") == original
    # a was the first under People, with b after it.
    ul.change_line(tmp_path, "remove", ul.line_id(a))
    ul.restore_line(tmp_path, a, before=ul.line_id(b), section="People")
    assert path.read_text(encoding="utf-8") == original


@pytest.mark.parametrize(
    "line",
    [
        OBSERVATION,  # ticked: a care run would act on it
        "- a plain bullet",
        "- Discuss: ",
        "- Discuss: A conflict.\n- [x] smuggled",
        "- Discuss: api_key: sk-live-abcdef0123456789",
        "- [ ] ",
        PLAIN + "\n- [x] smuggled",
        PLAIN + "\r",
        "- [ ] api_key: sk-live-abcdef0123456789 — unsure because x; source: y; 2026-11-20",
        "- [ ] " + "w" * ul.MAX_RESTORE_CHARS,
        "- [ ] q\u2028- [x] evil",  # line separator
        "- [ ] q\u2029- [x] evil",  # paragraph separator
        "- [ ] q\x85- [x] evil",  # NEL
        "- [ ] q\x0b- [x] evil",  # VT
        "- [ ] q\x0c- [x] evil",  # FF
        "- [ ] q\x00 nul",
        "- [ ] q\u202e bidi override",
        "- [ ] q\u200b zero width",
        "- [ ] q\tTab",
        "\t- [ ] indented with a tab",
        "  - [ ] indented with spaces",
        "-\u00a0[ ] no-break space before the box",
        "- [ ]\u00a0no-break space after the box",
        "- [\u00a0] no-break space in the box",
    ],
)
def test_restore_refuses_anything_but_one_unticked_item_line(tmp_path: Path, line: str) -> None:
    path = _write(tmp_path, LIST)
    with pytest.raises(ul.UnsureError) as caught:
        ul.restore_line(tmp_path, line)
    assert (caught.value.status, caught.value.code) == (400, "bad_request")
    assert path.read_text(encoding="utf-8") == LIST


def test_route_restores_a_removed_line(setup: SimpleNamespace) -> None:
    path = _write(setup.vault, LIST)
    post = setup.client.post
    assert post("/api/memory/unsure", json={"workspace": "personal", "op": "remove", "id": ul.line_id(DROP)}).status_code == 200
    resp = post("/api/memory/unsure", json={"workspace": "personal", "op": "restore", "line": DROP, "before": ul.line_id(OBSERVATION)})
    assert resp.status_code == 200
    assert path.read_text(encoding="utf-8") == LIST
    assert post("/api/memory/unsure", json={"workspace": "personal", "op": "restore"}).status_code == 400
    assert post("/api/memory/unsure", json={"workspace": "personal", "op": "restore", "line": OBSERVATION}).json()["code"] == "bad_request"
    assert post("/api/memory/unsure", json={"workspace": "personal", "op": "restore", "line": DROP, "before": "../x"}).status_code == 400
    assert post("/api/memory/unsure", json={"workspace": "personal", "op": "restore", "line": DROP, "after": 3}).status_code == 400
    assert post("/api/memory/unsure", json={"workspace": "personal", "op": "restore", "line": DROP, "section": "a\u2028b"}).status_code == 400


@pytest.mark.parametrize(
    ("destination", "allowed"),
    [
        ("People/Mo.md", True),
        ("projects/active/Northwind/Northwind.md", True),
        ("profile", True),
        ("memory", True),
        ("", False),
        ("../../.ssh/authorized_keys", False),
        ("../People/Mo.md", False),
        ("/etc/passwd.md", False),
        ("~/notes/x.md", False),
        ("People/./Mo.md", False),
        ("People//Mo.md", False),
        ("People/.hidden.md", False),
        (".ciaoignore", False),
        ("People\\Mo.md", False),
        ("C:/x.md", False),
        ("People/Mo.txt", False),
        ("People/Mo", False),
        ("Workspace/Care-Report.md", False),
        ("Workspace/Unsure.md", False),
        ("workspace/Proposals/x.md", False),
        ("automations/daily/PROMPT.md", False),
        ("AGENTS.md", False),
        ("agents.md", False),
        ("People/Mo\u202e.md", False),
        ("regions", False),
        # Case and compatibility tricks a case-insensitive disk would resolve to a protected file.
        ("AGENTſ.md", False),
        ("Workſpace/Unsure.md", False),
        ("automationſ/x/PROMPT.md", False),
        ("WORKSPACE/Unsure.md", False),
        ("wor\u212aspace/Unsure.md", False),  # Kelvin sign
        ("\uff37orkspace/Unsure.md", False),  # fullwidth W
        ("\uff21\uff27\uff25\uff2e\uff34\uff33.md", False),  # fullwidth AGENTS
        ("Agents.MD", False),
        ("Workspace./Unsure.md", False),
        ("Workspace /Unsure.md", False),
        ("People/Mo.md.", False),
        ("People /Mo.md", False),
        ("Profile", False),
    ],
)
def test_the_parser_flags_a_destination_an_approval_may_not_write(destination: str, allowed: bool) -> None:
    line = f"- [ ] Mo works at Acme? \"Mo works at Acme.\" — unsure because x; to: {destination}; source: chat-1; 2026-11-20"
    item = ul.parse_item(line)
    if destination:
        assert item["destination"] == destination
    assert item["destination_ok"] is allowed
    assert ul.destination_allowed(destination) is allowed


def test_the_route_hands_the_page_the_destination_flag(setup: SimpleNamespace) -> None:
    hostile = '- [ ] Mo works at Acme? "x" — unsure because y; to: ../../.ssh/authorized_keys; source: chat-1; 2026-11-20'
    fine = '- [ ] Mo works at Acme too? "x" — unsure because y; to: People/Mo.md; source: chat-1; 2026-11-20'
    _write(setup.vault, "# Unsure\n" + hostile + "\n" + fine + "\n")
    items = setup.client.get("/api/memory/unsure?workspace=personal").json()["items"]
    assert [(i["destination"], i["destination_ok"]) for i in items] == [
        ("../../.ssh/authorized_keys", False),
        ("People/Mo.md", True),
    ]


@pytest.mark.parametrize("line", [
    PLAIN,
    '- [ ] Question? "Exact." — unsure because x; source: chat-1',
    '- [ ] Question? — unsure because x; to: profile; source: chat-1',
    '- [ ] Question? "Exact." — unsure because x; to: Workspace/Unsure.md; source: chat-1',
    '- [ ] drop elsewhere: "Exact." — unsure because x',
    '- [ ] category: "Exact." — unsure because x; to: profile',
])
def test_direct_tick_refuses_incomplete_or_unsupported_changes(setup: SimpleNamespace, line: str) -> None:
    path = _write(setup.vault, "# Unsure\n" + line + "\n")
    before = path.read_bytes()
    resp = setup.client.post("/api/memory/unsure", json={"workspace": "personal", "op": "tick", "id": ul.line_id(line)})
    assert resp.status_code == 422
    assert resp.json()["code"] == "incomplete_change"
    assert path.read_bytes() == before


@pytest.mark.parametrize("line", [
    COMPLETE, DROP, RESTORE,
    '- [ ] observation: Keep this? "Exact." — unsure because x; to: memory; source: chat-1',
])
def test_direct_tick_accepts_complete_supported_changes(setup: SimpleNamespace, line: str) -> None:
    path = _write(setup.vault, "# Unsure\n" + line + "\n")
    response = setup.client.post("/api/memory/unsure", json={"workspace": "personal", "op": "tick", "id": ul.line_id(line)})
    assert response.status_code == 200
    assert line.replace("[ ]", "[x]", 1) in path.read_text(encoding="utf-8")


def test_checked_ambiguous_row_can_be_unticked(setup: SimpleNamespace) -> None:
    checked = PLAIN.replace("[ ]", "[x]")
    path = _write(setup.vault, "# Unsure\n" + checked + "\n")
    response = setup.client.post("/api/memory/unsure", json={"workspace": "personal", "op": "untick", "id": ul.line_id(checked)})
    assert response.status_code == 200
    assert PLAIN in path.read_text(encoding="utf-8")


def test_care_checker_classifies_checked_rows_without_changing_the_file(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    from ciao import cli

    valid = '- [x] Remember this? "Exact." — unsure because x; to: profile; source: chat-1'
    ambiguous = PLAIN.replace("[ ]", "[x]")
    path = _write(tmp_path, f"# Unsure\n{valid}\n{ambiguous}\n")
    before = path.read_bytes()
    assert cli.main(["unsure-check", "--vault-root", str(tmp_path)]) == 0
    data = json.loads(capsys.readouterr().out)
    assert [(row["raw"], row["eligible"]) for row in data["items"]] == [(valid, True), (ambiguous, False)]
    assert data["items"][0]["blocker"] == ""
    assert data["items"][1]["blocker"] in {"missing_exact_text", "missing_destination", "malformed"}
    assert path.read_bytes() == before


def test_care_checker_refuses_linked_list(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    from ciao import cli

    outside = tmp_path / "outside.md"
    outside.write_text(PLAIN, encoding="utf-8")
    vault = tmp_path / "vault"
    (vault / "Workspace").mkdir(parents=True)
    (vault / "Workspace" / "Unsure.md").symlink_to(outside)
    assert cli.main(["unsure-check", "--vault-root", str(vault)]) == 2
    assert not capsys.readouterr().out
    assert outside.read_text(encoding="utf-8") == PLAIN


def test_a_line_id_has_nothing_after_it() -> None:
    good = ul.line_id(PLAIN)
    assert ul.is_line_id(good)
    assert not ul.is_line_id(good + "\n")
    assert not ul.is_line_id(good + " ")


@pytest.fixture
def discussion(setup):
    from ciao.sessions import StateStore
    from ciao.transcripts import TranscriptStore
    from ciao.web.project_chats import ProjectChatManager

    cfg = setup.app.state.config
    pcm = ProjectChatManager(cfg, state_store=StateStore(cfg.state_path, setup.root, cfg.media_root),
                             transcript_store=TranscriptStore(setup.root, setup.root / "transcripts"),
                             path=setup.root / "web_projects.json")
    setup.app.state.project_chat_manager = pcm
    general = next(p for p in pcm.list_projects("personal") if p.name == "General")
    return SimpleNamespace(pcm=pcm, cfg=cfg, endpoint=f"/api/projects/{general.project_id}/chats")


def _discussion_token(setup):
    return setup.client.get("/api/memory/unsure?workspace=personal").json()["discussion_token"]


def test_discussion_link_survives_reload_and_only_its_successful_archive_clears_finding(setup, monkeypatch, discussion):
    pcm, cfg, endpoint = discussion.pcm, discussion.cfg, discussion.endpoint
    conflict = "- Discuss: Which launch date was confirmed?"
    original = f"# Unsure\n{conflict}\n{OBSERVATION}\n{PLAIN}\n{COMPLETE}\n"
    path = _write(setup.vault, original)
    other = _write(setup.root / "memory-vault/work", original)
    body = {"title": "Settle launch date", "unsure_item_id": ul.line_id(conflict), "unsure_token": _discussion_token(setup), "unsure_section": "Unsure"}
    chat = setup.client.post(endpoint, json=body).json()["chat_id"]
    # As in older registries, live discussions only need the active key.
    assert "unsure_discussion" not in json.loads(pcm._path.read_text())["chats"][chat]
    pcm._load()
    assert setup.client.get(f"/api/chats/{chat}").json()["unsure_discussion"] is True
    assert setup.client.post(endpoint, json=body).json()["chat_id"] == chat
    assert setup.client.get("/api/memory/unsure?workspace=personal").json()["items"][0]["discussion_chat_id"] == chat
    assert "discussion_chat_id" not in setup.client.get("/api/memory/unsure?workspace=work").json()["items"][0]
    for invalid in (OBSERVATION, COMPLETE):
        assert setup.client.post(endpoint, json={**body, "unsure_item_id": ul.line_id(invalid)}).status_code == 409
    unrelated = setup.client.post(endpoint, json={"title": body["title"]}).json()["chat_id"]
    assert "unsure_discussion" not in setup.client.get(f"/api/chats/{unrelated}").json()
    assert setup.client.post(f"/api/chats/{unrelated}/archive").is_success
    with monkeypatch.context() as patch:
        def fail(*args):
            raise OSError("archive unavailable")
        patch.setattr(pcm, "_read_archive_inputs", fail)
        with pytest.raises(OSError):
            setup.client.post(f"/api/chats/{chat}/archive")
    assert path.read_text() == original
    assert setup.client.post(f"/api/chats/{chat}/archive").is_success
    assert path.read_text() == original.replace(conflict + "\n", "")
    assert other.read_text() == original
    pcm._load()
    archived = setup.client.get(f"/api/chats/{chat}").json()
    assert archived["archived"] and archived["unsure_discussion"]

    # Reintroducing the same text after a completed archive is a new finding.
    path.write_text(original)
    assert setup.client.post(f"/api/chats/{chat}/archive").is_success
    assert path.read_text() == original
    body["unsure_token"] = _discussion_token(setup)
    successor = setup.client.post(endpoint, json=body).json()["chat_id"]
    assert successor != chat
    changed = original.replace(conflict, "- [x] Previously checked: launch date")
    path.write_text(changed)
    assert setup.client.post(f"/api/chats/{successor}/archive").is_success
    assert path.read_text() == changed

    # Even the same logical workspace cannot carry an old link to a replacement vault.
    path.write_text(original)
    body["unsure_token"] = _discussion_token(setup)
    previous = setup.client.post(endpoint, json=body).json()["chat_id"]
    replacement = _write(setup.root / "replacement", original)
    cfg.workspaces["personal"].vault_root = str(replacement.parent.parent)
    assert "discussion_chat_id" not in setup.client.get("/api/memory/unsure?workspace=personal").json()["items"][0]
    assert setup.client.post(f"/api/chats/{previous}/archive").is_success
    assert replacement.read_text() == path.read_text() == original


def test_renumbered_duplicate_in_another_section_is_not_the_linked_finding(setup, discussion):
    line = "- Discuss: same text"
    path = _write(setup.vault, f"# First\n{line}\n# Second\n{line}\n")
    body = {"unsure_item_id": ul.line_id(line), "unsure_token": _discussion_token(setup), "unsure_section": "First"}
    chat = setup.client.post(discussion.endpoint, json=body).json()["chat_id"]
    surviving = f"# First\n# Second\n{line}\n"
    path.write_text(surviving)
    assert setup.client.post(discussion.endpoint, json=body).status_code == 409
    assert "discussion_chat_id" not in setup.client.get("/api/memory/unsure?workspace=personal").json()["items"][0]
    assert setup.client.post(f"/api/chats/{chat}/archive").is_success
    assert path.read_text() == surviving
    path.write_text(f"# First\n{line}\n{line}\n")
    body["unsure_token"] = _discussion_token(setup)
    assert setup.client.post(discussion.endpoint, json=body).status_code == 409


def test_cleanup_write_failure_is_not_replayed_after_committed_archive(setup, discussion, monkeypatch):
    line = "- Discuss: evidence"
    path = _write(setup.vault, line + "\n")
    body = {"unsure_item_id": ul.line_id(line), "unsure_token": _discussion_token(setup), "unsure_section": ""}
    chat = setup.client.post(discussion.endpoint, json=body).json()["chat_id"]
    from unittest.mock import AsyncMock, Mock
    from ciao.web.project_chats import ArchiveOutcome

    pcm = discussion.pcm
    postprocess = AsyncMock()
    publish = Mock(wraps=pcm._events.publish)
    monkeypatch.setattr(pcm._events, "publish", publish)
    monkeypatch.setattr(pcm, "run_archive_postprocess", postprocess)
    monkeypatch.setattr(pcm, "_read_archive_inputs", lambda *args: ArchiveOutcome(setup.root / "chat.md", 1))
    def fail(*args, **kwargs):
        raise OSError("vault read-only")
    with monkeypatch.context() as patch:
        patch.setattr(ul, "write_queue_atomically", fail)
        assert setup.client.post(f"/api/chats/{chat}/archive").is_success
    postprocess.assert_awaited_once()
    assert any(args[0]["type"] == "chat_archived" for args, _ in publish.call_args_list)
    discussion.pcm._load()
    assert setup.client.post(f"/api/chats/{chat}/archive").is_success
    assert path.read_text() == line + "\n"


def test_discussion_creation_lock_contention_and_failed_registry_write(setup, discussion, monkeypatch):
    from ciao.workspaces import acquire_workspace_registry

    line = "- Discuss: evidence"
    _write(setup.vault, line + "\n")
    body = {"unsure_item_id": ul.line_id(line), "unsure_token": _discussion_token(setup), "unsure_section": ""}
    with acquire_workspace_registry(discussion.cfg):
        assert setup.client.post(discussion.endpoint, json=body).status_code == 503
    with monkeypatch.context() as patch:
        def fail():
            raise OSError("disk full")
        patch.setattr(discussion.pcm, "_save", fail)
        assert setup.client.post(discussion.endpoint, json=body).status_code == 503
    assert setup.client.post(discussion.endpoint, json=body).status_code == 201


@pytest.mark.parametrize("committed", [False, True])
def test_archive_registry_fault_consumes_link_only_with_committed_archive(setup, discussion, monkeypatch, committed):
    line = "- Discuss: same words"
    original = line + "\n"
    path = _write(setup.vault, original)
    body = {"unsure_item_id": ul.line_id(line), "unsure_token": _discussion_token(setup), "unsure_section": ""}
    chat_id = setup.client.post(discussion.endpoint, json=body).json()["chat_id"]
    pcm = discussion.pcm
    save = pcm._save
    chat = pcm.get_chat(chat_id)
    def fail_at_commit(*args, **kwargs):
        if not chat.archived:
            return save(*args, **kwargs)
        if committed:
            save(*args, **kwargs)
        raise OSError("archive registry failure")
    with monkeypatch.context() as patch:
        patch.setattr(pcm, "_save", fail_at_commit)
        if committed:
            assert setup.client.post(f"/api/chats/{chat_id}/archive").is_success
            assert path.read_text() == ""
        else:
            with pytest.raises(OSError):
                setup.client.post(f"/api/chats/{chat_id}/archive")
            assert path.read_text() == original
    pcm._load()
    if committed:
        path.write_text(original)
    assert setup.client.post(f"/api/chats/{chat_id}/archive").is_success
    assert path.read_text() == (original if committed else "")


def test_care_starting_during_archive_keeps_finding(setup, discussion, monkeypatch):
    line = "- Discuss: evidence"
    path = _write(setup.vault, line + "\n")
    chat = setup.client.post(discussion.endpoint, json={"unsure_item_id": ul.line_id(line), "unsure_token": _discussion_token(setup), "unsure_section": ""}).json()["chat_id"]
    pcm = discussion.pcm
    running = False
    def read_archive(*args):
        nonlocal running
        running = True
        return None
    monkeypatch.setattr(pcm, "_read_archive_inputs", read_archive)
    monkeypatch.setattr(pcm, "schedule_store", SimpleNamespace(list_entries=lambda: [], delete_owned_by=lambda _: [],
                        get_with_revision=lambda _: (SimpleNamespace(last_status="running"), "revision") if running else None))
    assert setup.client.post(f"/api/chats/{chat}/archive").is_success
    assert path.read_text() == line + "\n"


@pytest.mark.parametrize("rendered", [False, True])
def test_project_completion_clears_only_rendered_discussions(setup, discussion, monkeypatch, rendered):
    from ciao.web.project_chats import ArchiveOutcome

    lines = ["- Discuss: first", "- Discuss: second"]
    original = "\n".join(lines) + "\n"
    path = _write(setup.vault, original)
    pcm = discussion.pcm
    moved = pcm.create_project("Moved", "personal")
    chats = []
    for line in lines:
        body = {"unsure_item_id": ul.line_id(line), "unsure_token": _discussion_token(setup), "unsure_section": ""}
        chat = setup.client.post(discussion.endpoint, json=body).json()["chat_id"]
        pcm.update_chat(chat, project_id=moved.project_id)
        chats.append(chat)
    outcome = ArchiveOutcome(setup.root / "chat.md", 1) if rendered else None
    monkeypatch.setattr(pcm, "_read_archive_inputs", lambda *args: outcome)
    pcm.complete_project(moved.project_id)
    assert all(pcm.get_chat(chat) is None for chat in chats)
    assert path.read_text() == ("" if rendered else original)


@pytest.mark.parametrize("duplicate", [False, True])
def test_surviving_or_restored_identical_bullet_never_inherits_discussion(setup, discussion, duplicate):
    line = "- Discuss: recurring question"
    path = _write(setup.vault, "# Unsure\n" + line + "\n")
    panel = "/api/memory/unsure?workspace=personal"
    body = {"unsure_item_id": ul.line_id(line), "unsure_token": _discussion_token(setup), "unsure_section": "Unsure"}
    chat = setup.client.post(discussion.endpoint, json=body).json()["chat_id"]
    if duplicate:
        with path.open("a") as stream:
            stream.write(line + "\n")
    decision = {"workspace": "personal", "op": "remove", "id": ul.line_id(line)}
    assert setup.client.post("/api/memory/unsure", json=decision).is_success
    if not duplicate:
        assert setup.client.post("/api/memory/unsure", json={"workspace": "personal", "op": "restore", "line": line}).is_success
    survivor = setup.client.get(panel).json()["items"][0]
    assert "discussion_chat_id" not in survivor
    assert setup.client.post(discussion.endpoint, json=body).status_code == 409
    fresh = {**body, "unsure_section": survivor["section"], "unsure_token": _discussion_token(setup)}
    assert setup.client.post(discussion.endpoint, json=fresh).json()["chat_id"] != chat
    assert setup.client.post(f"/api/chats/{chat}/archive").is_success
    assert line in path.read_text()


def test_lost_discussion_response_leaves_initial_pin_and_retries_respect_unpin(setup, discussion):
    line = "- Discuss: recurring question"
    path = _write(setup.vault, line + "\n")
    body = {"unsure_item_id": ul.line_id(line), "unsure_token": _discussion_token(setup), "unsure_section": ""}
    setup.client.post(discussion.endpoint, json=body).raise_for_status()  # response never reached the browser
    discussion.pcm._load()
    retried = setup.client.post(discussion.endpoint, json=body).json()
    assert retried["discussion_reused"] and retried["pinned_file_path"] == path.as_posix()
    assert retried["pin_revision"] == 1 and retried["user_turn_count"] == 0
    discussion.pcm.set_chat_pin(retried["chat_id"], "", expected_revision=1)
    again = setup.client.post(discussion.endpoint, json=body).json()
    assert again["pinned_file_path"] == "" and again["pin_revision"] == 2
    assert again["dismissed_pin_paths"] == [path.as_posix()]


def test_stale_vault_or_revision_cannot_create_or_reuse_discussion(setup, discussion, monkeypatch):
    line = "# First\n- Discuss: release\n"
    path = _write(setup.vault, line)
    body = {"unsure_item_id": ul.line_id("- Discuss: release"), "unsure_section": "First", "unsure_token": _discussion_token(setup)}
    replacement = _write(setup.root / "replacement", line)
    discussion.cfg.workspaces["personal"].vault_root = str(replacement.parent.parent)
    assert setup.client.post(discussion.endpoint, json=body).status_code == 409
    current = {**body, "unsure_token": _discussion_token(setup)}
    with monkeypatch.context() as patch:
        def disabled(*args, **kwargs):
            raise ValueError("disabled provider")
        patch.setattr(discussion.pcm, "create_chat", disabled)
        assert setup.client.post(discussion.endpoint, json=current).status_code == 404
    assert setup.client.post(discussion.endpoint, json=current).status_code == 201
    assert setup.client.post(discussion.endpoint, json=body).status_code == 409
    assert path.read_text() == replacement.read_text() == line


def test_archive_skips_busy_unsure_lock_without_waiting(setup, discussion, monkeypatch):
    line = "- Discuss: conflicting schedules"
    path = _write(setup.vault, line + "\n")
    body = {"unsure_item_id": ul.line_id(line), "unsure_section": "", "unsure_token": _discussion_token(setup)}
    chat = setup.client.post(discussion.endpoint, json=body).json()["chat_id"]
    attempts = []
    def busy(_path, *, timeout_s):
        from ciao.file_kernel import QueueLockError
        attempts.append(timeout_s)
        raise QueueLockError("busy")
    monkeypatch.setattr(ul, "queue_lock", busy)
    assert setup.client.post(f"/api/chats/{chat}/archive").is_success
    assert attempts == [0]
    assert path.read_text() == line + "\n"
    discussion.pcm._load()
    assert setup.client.get(f"/api/chats/{chat}").json()["unsure_discussion"] is True


def test_duplicate_chat_bindings_do_not_pick_a_discussion(setup, discussion):
    line = "- Discuss: conflicting schedules"
    other = "- Discuss: independent finding"
    path = _write(setup.vault, f"{line}\n{other}\n")
    body = {"unsure_item_id": ul.line_id(line), "unsure_token": _discussion_token(setup), "unsure_section": ""}
    chat_id = setup.client.post(discussion.endpoint, json=body).json()["chat_id"]
    chat = discussion.pcm.get_chat(chat_id)
    discussion.pcm.create_chat(chat.project_id, _unsure_scope=chat.unsure_scope, _unsure_finding_key=chat.unsure_finding_key)
    discussion.pcm._load()

    result = setup.client.get("/api/memory/unsure?workspace=personal").json()
    assert "discussion_chat_id" not in result["items"][0]
    assert setup.client.post(discussion.endpoint, json=body).status_code == 409
    setup.client.post("/api/memory/unsure", json={
        "workspace": "personal", "op": "remove", "id": ul.line_id(other),
    }).raise_for_status()
    body["unsure_token"] = _discussion_token(setup)
    assert setup.client.post(discussion.endpoint, json=body).status_code == 409
    assert setup.client.post(f"/api/chats/{chat_id}/archive").is_success
    assert path.read_text() == line + "\n"


@pytest.mark.parametrize("first_action", ["archive", "dismiss"])
def test_managed_changes_preserve_an_independent_link(setup, discussion, first_action):
    first, second = "- Discuss: first", "- Discuss: second"
    path = _write(setup.vault, f"# Unsure\n{first}\n{second}\n{COMPLETE}\n")
    panel = "/api/memory/unsure?workspace=personal"
    token = setup.client.get(panel).json()["discussion_token"]
    def link(line):
        body = {"unsure_item_id": ul.line_id(line), "unsure_section": "Unsure", "unsure_token": token}
        return setup.client.post(discussion.endpoint, json=body).json()["chat_id"]
    def mutate(**body):
        setup.client.post("/api/memory/unsure", json={"workspace": "personal", **body}).raise_for_status()
    a, b = link(first), link(second)
    if first_action == "archive":
        setup.client.post(f"/api/chats/{a}/archive").raise_for_status()
    else:
        mutate(op="remove", id=ul.line_id(first))
    assert first not in path.read_text()
    token = setup.client.get(panel).json()["discussion_token"]
    assert link(second) == b
    mutate(op="restore", line=first, section="Unsure")
    mutate(op="tick", id=ul.line_id(COMPLETE))
    mutate(op="untick", id=ul.line_id(COMPLETE.replace("[ ]", "[x]", 1)))
    discussion.pcm._load()
    items = {row["id"]: row for row in setup.client.get(panel).json()["items"]}
    assert "discussion_chat_id" not in items[ul.line_id(first)]
    assert items[ul.line_id(second)]["discussion_chat_id"] == b
    setup.client.post(f"/api/chats/{b}/archive").raise_for_status()
    assert second not in path.read_text() and first in path.read_text() and COMPLETE in path.read_text()


@pytest.mark.parametrize("fault", ["registry", "external_replacement"])
def test_failed_link_transfer_does_not_retarget_identical_text(setup, discussion, monkeypatch, fault):
    linked, other = "- Discuss: linked", "- Discuss: other"
    path = _write(setup.vault, f"{linked}\n{other}\n")
    body = {"unsure_item_id": ul.line_id(linked), "unsure_section": "", "unsure_token": _discussion_token(setup)}
    chat = setup.client.post(discussion.endpoint, json=body).json()["chat_id"]
    with monkeypatch.context() as patch:
        if fault == "registry":
            def fail():
                raise OSError("registry unavailable")
            patch.setattr(discussion.pcm, "_save", fail)
        else:
            write = ul.write_queue_atomically
            def replace_after_publish(path, text, **kwargs):
                stamp = write(path, text, **kwargs)
                write(path, text)  # identical bytes, different inode
                return stamp
            patch.setattr(ul, "write_queue_atomically", replace_after_publish)
        response = setup.client.post("/api/memory/unsure", json={"workspace": "personal", "op": "remove", "id": ul.line_id(other)})
        response.raise_for_status()
        assert "discussion_chat_id" not in response.json()["items"][0]
    discussion.pcm._load()
    setup.client.post(f"/api/chats/{chat}/archive").raise_for_status()
    assert path.read_text() == linked + "\n"


def test_unreadable_registry_cannot_publish_a_tentative_discussion(setup, discussion):
    line = "- Discuss: release"
    _write(setup.vault, line + "\n")
    body = {"unsure_item_id": ul.line_id(line), "unsure_section": "", "unsure_token": _discussion_token(setup)}
    registry = discussion.pcm._path
    saved = registry.read_bytes()
    registry.write_bytes(b"{")
    for _ in range(2):
        assert setup.client.post(discussion.endpoint, json=body).status_code == 503
        assert "discussion_chat_id" not in setup.client.get("/api/memory/unsure?workspace=personal").json()["items"][0]
    registry.write_bytes(saved)
    assert setup.client.post(discussion.endpoint, json=body).status_code == 201


def test_discussion_creation_recovers_verified_postcommit_failure(setup, discussion, monkeypatch):
    line = "- Discuss: release"
    _write(setup.vault, line + "\n")
    body = {"unsure_item_id": ul.line_id(line), "unsure_section": "", "unsure_token": _discussion_token(setup)}
    save = discussion.pcm._save
    def committed():
        save()
        raise ValueError("failed after commit")
    with monkeypatch.context() as patch:
        patch.setattr(discussion.pcm, "_save", committed)
        created = setup.client.post(discussion.endpoint, json=body)
    assert created.status_code == 201
    assert setup.client.post(discussion.endpoint, json=body).json()["chat_id"] == created.json()["chat_id"]


def test_automatic_archive_never_reencodes_corrupt_utf8(setup, discussion):
    line = "- Discuss: release"
    path = _write(setup.vault, "")
    original = b"unrelated: \xff\n" + line.encode() + b"\n"
    path.write_bytes(original)
    body = {"unsure_item_id": ul.line_id(line), "unsure_section": "", "unsure_token": _discussion_token(setup)}
    chat = setup.client.post(discussion.endpoint, json=body).json()["chat_id"]
    assert setup.client.post(f"/api/chats/{chat}/archive").is_success
    assert path.read_bytes() == original


@pytest.mark.asyncio
async def test_cancelled_unsure_write_keeps_claim_until_link_transfer(setup, discussion, monkeypatch):
    from starlette.requests import Request
    from ciao.web import routes_api
    from ciao.workspaces import WorkspaceRegistryConflict, acquire_workspace_registry

    first, second = "- Discuss: first", "- Discuss: second"
    path = _write(setup.vault, f"{first}\n{second}\n")
    body = {"unsure_item_id": ul.line_id(second), "unsure_section": "", "unsure_token": _discussion_token(setup)}
    chat = setup.client.post(discussion.endpoint, json=body).json()["chat_id"]
    started, release = threading.Event(), threading.Event()
    change = routes_api._change_unsure_decision
    def wait_and_write(*args):
        started.set()
        assert release.wait(5)
        return change(*args)
    monkeypatch.setattr(routes_api, "_change_unsure_decision", wait_and_write)
    async def receive():
        return {"type": "http.request", "body": json.dumps({"workspace": "personal", "op": "remove", "id": ul.line_id(first)}).encode()}
    request = Request({"type": "http", "app": setup.app, "method": "POST", "headers": []}, receive)
    task = asyncio.create_task(routes_api.unsure_list(request))
    try:
        assert await asyncio.to_thread(started.wait, 5)
        task.cancel()
        await asyncio.sleep(0)
        with pytest.raises(WorkspaceRegistryConflict), acquire_workspace_registry(discussion.cfg):
            pass
    finally:
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert path.read_text() == second + "\n"
    discussion.pcm._load()
    assert setup.client.get("/api/memory/unsure?workspace=personal").json()["items"][0]["discussion_chat_id"] == chat
