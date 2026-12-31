"""Helpers for tests of ACP sessions and the scripted agent in ``tests/fixtures/acp``."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

from ciao.providers.acp.connection import AcpConnection
from ciao.providers.acp.permissions import PermissionBroker
from ciao.providers.acp.session import AcpSession, SessionJournal
from ciao.providers.acp.spec import AgentSpec

FAKE_AGENT = Path(__file__).parent / "fixtures" / "acp" / "fake_agent.py"


def offline_session(spec: AgentSpec, session_id: str, *, journal: Any = None) -> AcpSession:
    """Initialize a real session for tests that feed updates without starting an agent."""
    return AcpSession(
        cast(AcpConnection, SimpleNamespace()),
        spec,
        session_id=session_id,
        config_options=[],
        journal=cast(SessionJournal, journal if journal is not None else SimpleNamespace(event=lambda _row: None)),
        broker=PermissionBroker(lambda _event: None),
    )


def write_scenario(tmp_path: Path, **scenario: Any) -> tuple[AgentSpec, Path]:
    """Write ``scenario`` and return a spec that runs the fake agent on it, and the calls-log path.

    ``spec_*`` keys are not scenario data: they override ``AgentSpec`` fields
    (``spec_initialize_timeout_s``, ``spec_client_meta``, ``spec_env``).
    """
    overrides = {k[len("spec_"):]: scenario.pop(k) for k in list(scenario) if k.startswith("spec_")}
    provider_id = str(scenario.pop("provider_id", "fake"))
    scenario_path = tmp_path / "scenario.json"
    scenario_path.write_text(json.dumps(scenario), encoding="utf-8")
    spec = AgentSpec(
        id=provider_id,
        binary=sys.executable,
        args=(str(FAKE_AGENT), str(scenario_path)),
        **overrides,
    )
    return spec, Path(str(scenario_path) + ".calls.jsonl")


def read_calls(path: Path) -> list[dict[str, Any]]:
    """Read complete calls in order, even while the agent is appending a line."""
    if not path.exists():
        return []
    # The agent terminates each record with LF. A poll can see a partial write.
    complete, _, _ = path.read_bytes().rpartition(b"\n")
    return [json.loads(line) for line in complete.split(b"\n") if line.strip()]
