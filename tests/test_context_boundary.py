from pathlib import Path

from ciao.web.conversation_log import _display_events


def test_history_retains_only_the_completed_compaction_boundary(tmp_path: Path) -> None:
    base = {"type": "CUSTOM", "name": "ciao.status", "timestamp": 100}
    events = [
        {**base, "value": {"message": message, "extra": "private"}, "ciao": {"shell": "private"}}
        for message in ("Compacting context", "thinking", "Compacted context", "Compacted context private")
    ]
    assert _display_events("chat", events, tmp_path / "log") == [
        {**base, "value": {"message": "Compacted context"}},
    ]
