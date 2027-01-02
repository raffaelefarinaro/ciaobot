"""Read supervisor state from the detached CLI without web dependencies."""

import json
from pathlib import Path
from typing import Any


def service_root() -> Path:
    return Path.home() / ".local/state/ciaobot/linux-updates"


def read_record(root: Path, name: str) -> dict[str, Any]:
    try:
        data = json.loads((root / f"{name}.json").read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def update_status(root: Path, *, automatic: bool | None = None,
                  phase: str = "", version: str = "") -> dict[str, object]:
    if automatic is None:
        automatic = read_record(root, "settings").get("automatic") is True
    result = read_record(root, "result")
    saved = result.get("phase")
    if saved not in ("updated", "failed", "rolled_back", "restarting"):
        saved = "idle"
    return {"automatic": automatic, "phase": phase or saved,
            "version": version or str(result.get("version", ""))}
