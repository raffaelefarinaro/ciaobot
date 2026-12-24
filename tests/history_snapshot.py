"""Read migrated AG-UI messages as the display rows asserted by renderer tests."""


def snapshot_rows(events: list[dict]) -> list[dict]:
    if not events:
        return []
    assert [e["type"] for e in events] == ["MESSAGES_SNAPSHOT"]
    return [{"role": m["role"], "content": m["content"], **m["ciao"]}
            for m in events[0]["messages"]]
