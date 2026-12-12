"""Unit tests for the shared connection-error annotation helpers (#178)."""

from ciao.providers.connect_errors import (
    annotate_reauth,
    classify_connection_error,
)


def test_classify_distinguishes_dns_from_refused_and_auth() -> None:
    """The category tells the operator whether to chase DNS, a refused
    port, a timeout, or a missing key (#178)."""
    assert classify_connection_error("getaddrinfo ENOTFOUND api.anthropic.com") == "dns"
    assert classify_connection_error("Unable to connect to API (ENOTFOUND)") == "dns"
    assert classify_connection_error("Temporary failure in name resolution") == "dns"
    assert classify_connection_error("connect ECONNREFUSED 127.0.0.1:11434") == "refused"
    assert classify_connection_error("connection refused") == "refused"
    assert classify_connection_error("ETIMEDOUT") == "timeout"
    assert classify_connection_error("connection timed out") == "timeout"
    assert classify_connection_error("Invalid API key provided") == "auth"
    assert classify_connection_error("401 Unauthorized") == "auth"
    assert classify_connection_error("403 Forbidden") == "auth"
    assert classify_connection_error("Not logged in. Please run /login") == "auth"
    # Bare status digits inside unrelated text don't trigger a false auth label.
    assert classify_connection_error("Generated 401 tokens") is None
    assert classify_connection_error("failed to fetch") == "connect"
    assert classify_connection_error("Model refused the request.") is None
    assert classify_connection_error("") is None


def test_auth_takes_precedence_over_dns_markers() -> None:
    """An auth error that happens to mention a host isn't mislabelled DNS."""
    assert classify_connection_error(
        "getaddrinfo ENOTFOUND api.anthropic.com: 401 Unauthorized"
    ) == "auth"


def test_invalidated_oauth_grant_is_reauth_not_auth() -> None:
    """An invalidated or revoked grant is a sign-in-again failure, not a
    missing key, so it gets its own category ahead of ``auth`` (#2648)."""
    assert classify_connection_error(
        "Encountered invalidated oauth token for user, failing request"
    ) == "reauth"
    assert classify_connection_error("invalid_grant: refresh token is invalid") == "reauth"
    assert classify_connection_error("Token has been expired or revoked.") == "reauth"
    assert classify_connection_error("Invalid API key provided") == "auth"
    assert classify_connection_error("Not logged in. Please run /login") == "auth"


def test_annotate_reauth_names_provider_upstream_and_action() -> None:
    """The operator sees which provider account to reconnect (#2648)."""
    raw = "Encountered invalidated oauth token for user, failing request"
    assert annotate_reauth(raw, "opencode", "openai/gpt-6.1-terra") == (
        f"{raw} (provider: opencode openai, action: sign in again)"
    )
    assert annotate_reauth(raw, "claude", "claude-sonnet-5-5") == (
        f"{raw} (provider: claude, action: sign in again)"
    )


def test_annotate_reauth_leaves_other_errors_and_is_idempotent() -> None:
    """Only reauth text changes, and a second pass adds nothing (#2648)."""
    raw = "Encountered invalidated oauth token for user, failing request"
    assert annotate_reauth("Invalid API key provided", "claude") == "Invalid API key provided"
    assert annotate_reauth("", "claude") == ""
    once = annotate_reauth(raw, "claude")
    assert annotate_reauth(once, "claude") == once


def test_acp_auth_required_does_not_claim_sign_in_expired() -> None:
    from ciao.providers.acp.provider import _AUTH_REQUIRED_REASON

    assert classify_connection_error(_AUTH_REQUIRED_REASON) == "auth"
    text = f"opencode could not complete the turn. {_AUTH_REQUIRED_REASON}"
    assert annotate_reauth(text, "opencode", "openai/gpt-6.2-sol-fast") == text


def test_explicit_opencode_sign_in_expiry_is_annotated() -> None:
    text = "This ChatGPT sign-in has expired or was revoked. Connect again."
    assert classify_connection_error(text) == "reauth"
    assert annotate_reauth(text, "opencode", "openai/gpt-6.2-sol-fast") == (
        f"{text} (provider: opencode openai, action: sign in again)"
    )
