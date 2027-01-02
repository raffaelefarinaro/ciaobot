"""Opt-in release benchmark. Run explicitly under pytest for home isolation."""

import json
from math import ceil
from pathlib import Path
from statistics import median
from time import perf_counter_ns, process_time_ns
from uuid import UUID

from ciao.web.project_chats import ChatInfo, ProjectInfo, _claude_projects_dir
from tests.test_is_session_local import _make_manager


def test_catalog_latency(tmp_path: Path) -> None:
    manager = _make_manager(tmp_path)
    for i in range(40):
        project = f"p{i}"
        manager._projects[project] = ProjectInfo(project, project, "personal")
    for i in range(2000):
        chat = ChatInfo(chat_id=f"c{i}", project_id=f"p{i % 40}", provider="claude",
                        session_id=str(UUID(int=i + 1)), archived=i >= 40)
        manager._chats[chat.chat_id] = chat
        directory = _claude_projects_dir(manager._agent_root_for_chat(chat.chat_id))
        assert directory.is_relative_to(tmp_path)
        directory.mkdir(parents=True, exist_ok=True)
        (directory / f"{chat.session_id}.jsonl").touch()

    def active_rows():
        return [c.to_dict(local=True) for c in manager.list_chats(active_only=True)]

    for name, read, count in (("active_rows", active_rows, 40),
                              ("full_catalog", manager.list_chats_dicts, 2000)):
        expected = read()
        assert len(expected) == count and all(row["local"] for row in expected)
        wall, cpu = [], []
        for _ in range(30):
            start, work = perf_counter_ns(), process_time_ns()
            rows = read()
            cpu.append((process_time_ns() - work) / 1e6)
            wall.append((perf_counter_ns() - start) / 1e6)
            assert rows == expected
            del rows
        print(json.dumps(dict(metric=name, rows=count, samples=len(wall),
                              median_ms=round(median(wall), 2),
                              p95_ms=round(sorted(wall)[ceil(.95 * len(wall)) - 1], 2),
                              median_cpu_ms=round(median(cpu), 2))))
