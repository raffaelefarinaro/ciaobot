"""Shared dispatcher for authenticated agent CLI and managed MCP operations.

The ``ciao`` command line running inside a managed provider shell posts
``{op, arguments}`` to ``POST /agent/v1/{op}`` with the chat's bearer token.
The dispatcher verifies the token with the :class:`AgentSessionRegistry`, then
runs the *same* operation the MCP adapter used to serve — resolved from the
shared module-level operation table in ``ciao.mcp_server`` and validated
through the same ``Tool.from_function`` metadata — inside the same auth
context, so every control-plane guard (workspace confinement, plan-mode gate,
unattended checks), the response envelope, argument validation and telemetry are
shared. The observable ``surface`` is ``"cli"`` in ``mcp_tool_calls.jsonl``.

Identity never comes from arguments: ``--chat`` and friends are ordinary tool
parameters authorised by the control plane against the token's principal.
"""
from __future__ import annotations

import logging
import time
from typing import Any, Literal

logger = logging.getLogger(__name__)

#: Bearer capability for the agent CLI, injected into the managed provider's
#: foreground shell only.
AGENT_TOKEN_ENV = "CIAO_AGENT_TOKEN"
#: Base URL the CLI posts to; ``{op}`` is appended.
AGENT_URL_ENV = "CIAO_AGENT_URL"


def _envelope_error(code: str, message: str, *, retryable: bool = False) -> dict[str, Any]:
    return {"ok": False, "error": {"code": code, "message": message, "retryable": retryable}}


class AgentDispatcher:
    """Run one registered control-plane operation for a bearer token."""

    def __init__(self, service: Any) -> None:
        self._service = service

    def operations(self) -> tuple[str, ...]:
        """Every operation the dispatcher can run."""
        return tuple(sorted(name for name, op in self._service.operation_table.items() if op.cli_exposed))

    async def dispatch(self, token: str, op: str, arguments: dict[str, Any], *, surface: Literal["cli", "mcp"] = "cli") -> tuple[int, dict[str, Any]]:
        """Return ``(http_status, envelope)``. Never raises for caller errors."""
        # Imported here: ``ciao.control_plane`` imports the chat manager, which
        # imports this module for the env constants, and the CLI must stay light.
        from mcp.server.auth.middleware.auth_context import auth_context_var
        from mcp.server.auth.middleware.bearer_auth import AuthenticatedUser
        from pydantic import ValidationError

        from ciao.control_plane import AgentPrincipal, ControlPlaneError
        from ciao.mcp_server import safe_mcp_error

        service = self._service
        if not token:
            return 401, _envelope_error("unauthorized", "A Ciaobot agent token is required.")
        access = (await service.registry.verify_token(token) if surface == "cli"
                  else await service.registry.verify_token(token, audience="mcp"))
        if access is None:
            return 401, _envelope_error("unauthorized", "The agent token is invalid or expired.")
        # Same scope the MCP mount used to require (``required_scopes=["ciaobot"]``);
        # every token the registry mints carries it today, so this only matters if
        # a second token type ever appears, and then it must not become a bypass.
        if "ciaobot" not in (access.scopes or []):
            return 403, _envelope_error("forbidden", "The agent token lacks the ciaobot scope.")
        operation = service.operation_table.get(op)
        if operation is None or (surface == "cli" and not operation.cli_exposed):
            return 404, _envelope_error("unknown_operation", f"Unknown Ciaobot operation '{op}'.")
        if not isinstance(arguments, dict):
            return 400, _envelope_error("invalid_request", "Arguments must be a JSON object.")

        started = time.perf_counter()
        auth_token = auth_context_var.set(AuthenticatedUser(access))
        surface_token = service.surface_var.set(surface)
        # Build the FastMCP Tool from the shared operation entry so argument
        # validation (pydantic) is byte-for-byte the schema the operation
        # defines. This is schema construction from the operation table,
        # independent of the caller's arguments; a failure here is a server
        # fault, not a client 400, so it stays outside the argument-validation
        # try below.
        try:
            try:
                tool = service.tool_for(operation)
            except Exception:  # noqa: BLE001 - internal fault, not a caller error
                if surface == "mcp":
                    logger.error("agent surface: failed to build tool for %s", op)
                else:
                    logger.exception("agent surface: failed to build tool for %s", op)
                return 500, _envelope_error("internal_error", "Ciaobot could not build the operation.")
            if surface == "mcp":
                # Validate separately so a callback's own ValidationError is
                # not confused with the SDK's argument-model validation.
                try:
                    if (tool.parameters.get("additionalProperties") is False
                            and arguments.keys() - tool.parameters.get("properties", {}).keys()):
                        return 400, _envelope_error("invalid_request", "Invalid operation arguments.")
                    prepared = tool.fn_metadata.pre_parse_json(arguments)
                    tool.fn_metadata.arg_model.model_validate(prepared)
                except Exception as exc:  # noqa: BLE001 - schema boundary
                    code = "invalid_request" if isinstance(exc, ValidationError) else "internal_error"
                    service._record_tool_call(
                        name=op, principal=AgentPrincipal.from_claims(access.claims or {}),
                        status="error", error_code=code,
                        duration_ms=int((time.perf_counter() - started) * 1000),
                    )
                    if code == "invalid_request":
                        return 400, _envelope_error(code, "Invalid operation arguments.")
                    return 500, _envelope_error(code, "Ciaobot could not validate the operation.")
            try:
                result = await tool.run(arguments)
            except Exception as exc:  # noqa: BLE001 - argument validation is the tool boundary
                # Validation can fail before _invoke records telemetry.
                principal = AgentPrincipal.from_claims(access.claims or {})
                cause = exc.__cause__
                if surface == "mcp" and isinstance(cause, ControlPlaneError):
                    service._record_tool_call(
                        name=op, principal=principal, status="error", error_code=cause.code,
                        duration_ms=int((time.perf_counter() - started) * 1000),
                    )
                    return 422, {"ok": False, "error": safe_mcp_error(cause.code, cause.retryable)}
                if surface == "mcp":
                    service._record_tool_call(
                        name=op, principal=principal, status="error", error_code="internal_error",
                        duration_ms=int((time.perf_counter() - started) * 1000),
                    )
                    logger.error("agent surface: %s failed during execution", op)
                    return 500, _envelope_error("internal_error", "Ciaobot could not complete the operation.")
                service._record_tool_call(
                    name=op,
                    principal=principal,
                    status="error",
                    error_code="invalid_request",
                    duration_ms=int((time.perf_counter() - started) * 1000),
                )
                # Preserve CLI compatibility; MCP never logs validation text.
                message = _validation_message(exc) if surface == "cli" else "Invalid operation arguments."
                logger.info("agent surface: %s rejected arguments: %s", op, message)
                return 400, _envelope_error("invalid_request", message)
        finally:
            service.surface_var.reset(surface_token)
            auth_context_var.reset(auth_token)
        if isinstance(result, dict):
            status = 200 if result.get("ok", True) else 422
            return status, result
        return 200, {"ok": True, "data": result}


def _validation_message(exc: Exception) -> str:
    text = str(exc).strip().splitlines()
    return text[0][:300] if text else exc.__class__.__name__
