"""Provider-specific mappings and approval policies."""

from __future__ import annotations

import re
from pathlib import Path

# Permission-mode strength, weakest first: ``plan`` is read-only, ``normal``
# asks before acting, ``auto`` acts with safer defaults, ``bypass`` skips
# approvals. Mirrors ``BridgeMode`` in ciao.models. The control plane uses it as
# an agent's ceiling when it creates or switches a chat's mode.
MODE_RANK: dict[str, int] = {"plan": 0, "normal": 1, "auto": 2, "bypass": 3}


# ── Ciaobot control-plane approval policy ────────────────────────────────
# Ciaobot operations reach the engine as managed MCP tools, not shell
# commands. No shell argv prefix is pre-approved: an allow rule is a prefix
# that a shell suffix could ride past, so auto mode keeps a card on every
# shell command and users who want no cards switch to `bypass`. The control
# plane keeps its own mode gates and ``unattended_forbidden``.


_CREDENTIAL_DIR_NAMES = frozenset({".runtime", "secrets"})
# `.env`, `.env.local`, `.env-local`, `.env_prod`, `.envrc`; not `.envelope`.
_ENV_FILE_NAME = re.compile(r"\.env(rc)?([._-].*)?")


def is_credential_adjacent(path: Path) -> bool:
    """True when *path* (already resolved) names a credential store: a `.env`
    file or variant, or anything at any depth under a `.runtime` or `secrets`
    directory. Comparison is case-insensitive, matching `Path.match` on Windows
    and on case-insensitive macOS volumes. `Path.match` cannot express this: it
    is right-anchored and treats `**` as one segment (#1746)."""
    if _ENV_FILE_NAME.fullmatch(path.name.casefold()):
        return True
    return any(part.casefold() in _CREDENTIAL_DIR_NAMES for part in path.parts)
